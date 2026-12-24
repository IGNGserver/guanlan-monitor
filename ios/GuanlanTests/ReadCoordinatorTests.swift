import Foundation
import XCTest
@testable import DeviceStateConsole

private actor Probe {
    private(set) var calls = 0
    private(set) var peak = 0
    private var running = 0

    func load() async throws -> Int {
        calls += 1
        let number = calls
        running += 1
        peak = max(peak, running)
        defer { running -= 1 }
        try await Task.sleep(for: .milliseconds(80))
        return number
    }
}

final class ReadCoordinatorTests: XCTestCase {
    @MainActor func testManualRefreshJoinsOneAttemptAndWakesAnIdlePage() async throws {
        let cycle = ReadCycle()
        let gate = AsyncStream<Void>.makeStream()
        var calls = 0
        var completions = 0
        let loop = Task {
            await cycle.run(first: .now) {
                calls += 1
                for await _ in gate.stream { break }
                return .now.advanced(by: .seconds(300))
            }
        }
        defer { loop.cancel(); gate.continuation.finish() }
        let first = Task { await cycle.refresh(); completions += 1 }
        let second = Task { await cycle.refresh(); completions += 1 }
        let limit = ContinuousClock.now.advanced(by: .seconds(3))
        while (calls < 1 || cycle.waitingRefreshes < 2) && ContinuousClock.now < limit { await Task.yield() }
        XCTAssertEqual(cycle.waitingRefreshes, 2)
        XCTAssertEqual(calls, 1)
        XCTAssertEqual(completions, 0)
        gate.continuation.yield()
        while completions < 2 && ContinuousClock.now < limit { await Task.yield() }
        XCTAssertEqual(completions, 2)
        XCTAssertEqual(calls, 1)
        let third = Task { await cycle.refresh(); completions += 1 }
        while (calls < 2 || cycle.waitingRefreshes < 1) && ContinuousClock.now < limit { await Task.yield() }
        XCTAssertEqual(calls, 2)
        XCTAssertEqual(completions, 2)
        loop.cancel()
        await loop.value
        _ = await (first.value, second.value, third.value)
        XCTAssertEqual(completions, 3)
    }

    @MainActor
    func testCancellingOnePullDoesNotReleaseAnotherWaiter() async {
        let cycle = ReadCycle()
        let gate = AsyncStream<Void>.makeStream()
        var attempts = 0
        let loop = Task {
            await cycle.run(first: nil) {
                attempts += 1
                for await _ in gate.stream { break }
                return nil
            }
        }
        defer { loop.cancel(); gate.continuation.finish() }
        let cancelled = Task { await cycle.refresh() }
        let waiting = Task { await cycle.refresh() }
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while (attempts == 0 || cycle.waitingRefreshes != 2) && ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertEqual(cycle.waitingRefreshes, 2)
        cancelled.cancel()
        await cancelled.value
        XCTAssertEqual(cycle.waitingRefreshes, 1)
        gate.continuation.yield()
        await waiting.value
        XCTAssertEqual(cycle.waitingRefreshes, 0)
        XCTAssertEqual(attempts, 1)
        cycle.finish()
        await loop.value
    }

    func testRateLimitSurvivesReattachmentButIsScoped() async throws {
        let reads = ReadCoordinator(), scope = UUID()
        let key = ReadKey.overview(.hour, 120)
        do {
            let _: Int = try await reads.read(scope: scope, key: key) { throw HubError.rateLimited(seconds: 60) }
            XCTFail("Expected the server cooldown")
        } catch HubError.rateLimited {}
        do {
            let _: Int = try await reads.read(scope: scope, key: key) { XCTFail("Retried during cooldown"); return 0 }
            XCTFail("Cooldown lost")
        } catch HubError.rateLimited {}
        let other = try await reads.read(scope: UUID(), key: key) { 1 }
        XCTAssertEqual(other, 1)
    }

    func testConcurrentWindowsShareAReadAndCanLeaveIndependently() async throws {
        let reads = ReadCoordinator(), scope = UUID(), probe = Probe()
        let first = Task { try await reads.read(scope: scope, key: .inventory) { try await probe.load() } }
        let second = Task { try await reads.read(scope: scope, key: .inventory) { try await probe.load() } }
        let third = Task { try await reads.read(scope: scope, key: .inventory) { try await probe.load() } }
        first.cancel()
        do {
            _ = try await first.value
            XCTFail("Cancelled waiter received a result")
        } catch is CancellationError {}
        let (left, right) = try await (second.value, third.value)
        XCTAssertEqual(left, right)
        let calls = await probe.calls
        XCTAssertEqual(calls, 1)
    }

    func testOverviewSharesOnlyMatchingRangesAndBudgets() async throws {
        let reads = ReadCoordinator(), scope = UUID(), probe = Probe()
        let keys: [ReadKey] = [.overview(.hour, 120), .overview(.hour, 120),
                               .overview(.day, 120), .overview(.hour, 240)]
        try await withThrowingTaskGroup(of: Int.self) { group in
            for key in keys {
                group.addTask { try await reads.read(scope: scope, key: key) { try await probe.load() } }
            }
            try await group.waitForAll()
        }
        let count = await probe.calls
        XCTAssertEqual(count, 3)
    }

    func testConstrainedAndNormalBudgets() async throws {
        for limit in [1, 2] {
            let reads = ReadCoordinator(), probe = Probe(), scope = UUID()
            await reads.setConstrained(limit == 1)
            try await withThrowingTaskGroup(of: Int.self) { group in
                for key in [ReadKey.version, .inventory, .overview(.fiveMinutes, 120)] {
                    group.addTask { try await reads.read(scope: scope, key: key) { try await probe.load() } }
                }
                try await group.waitForAll()
            }
            let peak = await probe.peak
            XCTAssertEqual(peak, limit)
        }
        XCTAssertEqual(PollPolicy.delay(base: 15, failures: 0, constrained: true), 30)
        XCTAssertEqual(PollPolicy.delay(base: 15, failures: 12, constrained: false), 120)
        XCTAssertEqual(PollPolicy.delay(base: 15, failures: 4, constrained: false, retryAfter: 300), 300)
    }

    func testScopeInvalidationCancelsLateWorkAndAllowsNewSession() async throws {
        let reads = ReadCoordinator(), scope = UUID()
        let key = ReadKey.traffic(DeviceKey("A"), TrafficQuery())
        let (started, signal) = AsyncStream<Void>.makeStream()
        let old = Task {
            try await reads.read(scope: scope, key: key) {
                signal.yield()
                signal.finish()
                try await Task.sleep(for: .seconds(10))
                return 1
            }
        }
        for await _ in started { break }
        await reads.cancel(scope: scope)
        do {
            _ = try await old.value
            XCTFail("Invalidated read survived sign-out")
        } catch is CancellationError {}
        let result = try await reads.read(scope: UUID(), key: key) { 2 }
        XCTAssertEqual(result, 2)
    }
}

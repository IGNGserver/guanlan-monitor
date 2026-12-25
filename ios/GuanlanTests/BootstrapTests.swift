import Foundation
import XCTest
@testable import DeviceStateConsole

private final class StartupVault: HubVault, @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var reads: Int { lock.withLock { count } }
    let gate: DispatchSemaphore?
    let failure: HubError?

    init(gate: DispatchSemaphore? = nil, failure: HubError? = nil) {
        self.gate = gate
        self.failure = failure
    }

    func read() throws -> HubCredential? {
        let first = lock.withLock { count += 1; return count == 1 }
        if first, let failure { throw failure }
        if first, let gate {
            guard gate.wait(timeout: .now() + 10) == .success else { throw HubError.storage }
            return HubCredential(id: UUID(), base: "https://example.invalid", issuedAt: .now,
                                 cookie: HubCookie(value: UUID().uuidString, expires: .now.addingTimeInterval(60)),
                                 backgroundAccess: false)
        }
        return nil
    }
    func write(_ credential: HubCredential) throws {}
    func clear() {}
    func retireLegacy() {}
}

final class BootstrapTests: XCTestCase {
    @MainActor private func makeMonitor(_ vault: StartupVault, timeout: Duration = .seconds(2)) -> Monitor {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let client = HubClient(cacheDirectory: directory, vault: vault)
        return Monitor(hub: client, publisher: WidgetPublisher(resolve: { .appOnly }),
                       store: PreferenceStore(directory: directory), restoreTimeout: timeout)
    }

    @MainActor func testWindowsShareOneDecision() async {
        let vault = StartupVault()
        let monitor = makeMonitor(vault)
        XCTAssertFalse(monitor.bootstrap.canSubmit)
        async let first: Void = monitor.bootstrapIfNeeded()
        async let second: Void = monitor.bootstrapIfNeeded()
        _ = await (first, second)
        await monitor.bootstrapIfNeeded()
        XCTAssertEqual(vault.reads, 1)
        XCTAssertTrue(monitor.bootstrap.canSubmit)
        XCTAssertNil(monitor.session)
    }

    @MainActor func testLockedAndCorruptStorageRequireExplicitRetry() async {
        for failure in [HubError.protectedData, .storage] {
            let monitor = makeMonitor(StartupVault(failure: failure))
            await monitor.bootstrapIfNeeded()
            XCTAssertEqual(monitor.bootstrap, .retry)
            XCTAssertEqual(monitor.problem, failure)
            await monitor.bootstrapIfNeeded(retry: true)
            XCTAssertEqual(monitor.bootstrap, .ready)
            XCTAssertNil(monitor.problem)
        }
    }

    @MainActor func testLateResultCannotInstallCredentials() async throws {
        // Keep the read pending until we observe the independent deadline,
        // even when a busy simulator suspends the test for several frames.
        let gate = DispatchSemaphore(value: 0)
        let monitor = makeMonitor(StartupVault(gate: gate), timeout: .milliseconds(30))
        let lookup = Task { await monitor.bootstrapIfNeeded() }
        let limit = ContinuousClock.now.advanced(by: .seconds(5))
        while monitor.bootstrap != .delayed, ContinuousClock.now < limit {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(monitor.bootstrap, .delayed)
        gate.signal()
        await lookup.value
        let current = await monitor.hub.currentSession()
        XCTAssertNil(current)
        XCTAssertNil(monitor.session)
        XCTAssertEqual(monitor.bootstrap, .retry)
    }

    @MainActor func testManualFailureRetainsOnlyTheMatchingSnapshotAndHonorsCooldown() async throws {
        let restored = DispatchSemaphore(value: 0)
        restored.signal()
        let monitor = makeMonitor(StartupVault(gate: restored))
        await monitor.bootstrapIfNeeded()
        let scope = try XCTUnwrap(monitor.session?.id)
        let page = ReadPage<Int>()
        let key = ReadKey.traffic(DeviceKey("a"), TrafficQuery())
        let replies = AsyncStream<Result<Int, HubError>>.makeStream()
        replies.continuation.yield(.success(1))
        replies.continuation.yield(.failure(.rateLimited(seconds: 60)))
        replies.continuation.yield(.success(3))
        replies.continuation.finish()
        let task = Task {
            await page.load(key, monitor: monitor, repeatEvery: nil, retry: 0) { _, _ in
                for await reply in replies.stream { return try reply.get() }
                throw HubError.invalidResponse
            }
        }
        defer { task.cancel() }
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while page.value == nil && ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertEqual(page.value, 1)
        let revision = page.revisionNumber
        await page.refresh(key, scope: scope)
        XCTAssertEqual(page.failure, .rateLimited(seconds: 60))
        XCTAssertFalse(page.loading)
        XCTAssertNotNil(page.retryDeadline)
        await page.refresh(key, scope: scope)
        XCTAssertEqual(page.revisionNumber, revision)
        XCTAssertEqual(page.value, 1)
        XCTAssertFalse(page.matches(.traffic(DeviceKey("b"), TrafficQuery()), scope: scope))
        page.clear()
        await task.value
        XCTAssertNil(page.retryDeadline)
    }

    @MainActor func testPageRejectsLateResponsesAndScopesManualRefresh() async throws {
        let restored = DispatchSemaphore(value: 0)
        restored.signal()
        let monitor = makeMonitor(StartupVault(gate: restored))
        await monitor.bootstrapIfNeeded()
        let scope = try XCTUnwrap(monitor.session?.id)
        let page = ReadPage<Int>()
        let first = ReadKey.overview(.hour, 120)
        let second = ReadKey.overview(.day, 120)
        let gate = AsyncStream<Int>.makeStream()
        let old = Task {
            await page.load(first, monitor: monitor, repeatEvery: nil, retry: 0) { _, _ in
                for await response in gate.stream { return response }
                throw CancellationError()
            }
        }
        defer { old.cancel(); gate.continuation.finish() }
        let limit = ContinuousClock.now.advanced(by: .seconds(5))
        while !page.loading && ContinuousClock.now < limit { await Task.yield() }
        XCTAssertTrue(page.matches(first, scope: scope))
        XCTAssertFalse(page.matches(first, scope: UUID()))
        let pull = Task { await page.refresh(first, scope: scope) }
        let replacement = Task {
            await page.load(second, monitor: monitor, repeatEvery: nil, retry: 0) { _, _ in 2 }
        }
        defer { replacement.cancel() }
        await pull.value
        while page.value == nil && ContinuousClock.now < limit { await Task.yield() }
        XCTAssertEqual(page.value, 2)
        let revision = page.revisionNumber
        gate.continuation.yield(1)
        await old.value
        XCTAssertEqual(page.value, 2)
        XCTAssertFalse(page.loading)
        await page.refresh(first, scope: scope)
        await page.refresh(second, scope: UUID())
        XCTAssertEqual(page.revisionNumber, revision)
        await page.refresh(second, scope: scope)
        XCTAssertNotEqual(page.revisionNumber, revision)
        replacement.cancel()
        await replacement.value
        let reattached = Task {
            await page.load(second, monitor: monitor, repeatEvery: nil, retry: 0) { _, _ in 3 }
        }
        defer { reattached.cancel() }
        await Task.yield()
        XCTAssertEqual(page.value, 2)
        page.clear()
        XCTAssertNil(page.value)
        XCTAssertFalse(page.matches(second, scope: scope))
    }
}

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
}

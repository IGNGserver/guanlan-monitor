import Foundation
import XCTest
@testable import DeviceStateConsole

@MainActor private final class Gate {
    private let signal = AsyncStream<Void>.makeStream()
    private(set) var entries = 0

    func wait() async {
        entries += 1
        for await _ in signal.stream { break }
    }

    func open() { signal.continuation.finish() }
}

@MainActor private final class RefreshHub: HubTransport {
    var devices = ["a", "b", "c", "d", "e", "f"]
    var inventoryGate: Gate?
    var metricsGates = [String: Gate]()
    var calls = [(id: String, budget: Int)]()

    func send(_ request: URLRequest) async throws -> HubResponse {
        let url = try XCTUnwrap(request.url)
        let data: Data
        switch url.lastPathComponent {
        case "instances":
            await inventoryGate?.wait()
            data = try JSONEncoder().encode(devices.map { DeviceSummary(deviceId: $0, hostname: $0, status: "online") })
        case "metrics":
            let id = url.deletingLastPathComponent().lastPathComponent
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
            let budget = try XCTUnwrap(query?.first { $0.name == "pointBudget" }?.value)
            calls.append((id, try XCTUnwrap(Int(budget))))
            await metricsGates[id]?.wait()
            data = Data("""
                {"device":{"deviceId":"\(id)","hostname":"\(id)","os":"linux","status":"online"},
                 "status":"online","window":"5m","latest":{},"series":{},
                 "rangeStart":"2026-01-01T00:00:00Z","rangeEnd":"2026-01-01T00:05:00Z"}
                """.utf8)
        default: throw HubError.invalidResponse
        }
        return HubResponse(status: 200, data: data, cookie: nil, etag: nil, retryAfter: nil, mimeType: "application/json")
    }

    nonisolated func invalidate() {}
}

@MainActor final class RefreshLifetimeTests: XCTestCase {
    private let scene = UUID()
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)

    private func waitUntil(file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool) async throws {
        let limit = ContinuousClock.now.advanced(by: .seconds(10))
        while !condition() {
            guard ContinuousClock.now < limit else {
                XCTFail("Timed out waiting for test gate", file: file, line: line)
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    private func connected(_ hub: RefreshHub) async throws -> Monitor {
        let vault = HubTestVault()
        try vault.write(HubCredential(id: UUID(), base: "https://example.invalid", issuedAt: .now,
                                      cookie: HubCookie(value: UUID().uuidString, expires: .now.addingTimeInterval(60)),
                                      backgroundAccess: false))
        let client = HubClient(cacheDirectory: directory, vault: vault, makeTransport: { hub })
        let monitor = Monitor(hub: client, publisher: WidgetPublisher(resolve: { .appOnly }),
                              store: PreferenceStore(directory: directory))
        await monitor.bootstrapIfNeeded()
        monitor.scene(scene, active: true, needsList: false)
        addTeardownBlock { @MainActor [scene, directory] in
            monitor.scene(scene, active: false, needsList: false)
            try? FileManager.default.removeItem(at: directory)
        }
        try await waitUntil { monitor.confirmed && !monitor.refreshing }
        return monitor
    }

    func testCheckAllKeepsCompletedPairsAndReachesStableTailDuringChurn() async throws {
        let hub = RefreshHub(), gate = Gate()
        let monitor = try await connected(hub)
        hub.metricsGates["c"] = gate
        let checks = DetailChecks()
        checks.checkAll(monitor: monitor)
        let input = checks.input(active: true, monitor: monitor)
        let task = Task { await checks.run(input, monitor: monitor) }
        defer { task.cancel(); gate.open() }
        try await waitUntil { gate.entries == 1 }
        XCTAssertEqual(monitor.coverage, 2)
        hub.devices.removeLast()
        let update = Task { await monitor.refresh() }
        try await waitUntil { monitor.fleet[DeviceKey("f")] == nil }
        await update.value
        XCTAssertEqual(checks.input(active: true, monitor: monitor), input)
        XCTAssertTrue(checks.checking)
        gate.open()
        try await waitUntil { !checks.checking }
        task.cancel()
        await task.value
        await monitor.checkDetails(all: false)
        XCTAssertEqual(hub.calls.map(\.id).sorted(), hub.devices)
        XCTAssertEqual(monitor.coverage, 5)
        checks.checkAll(monitor: monitor)
        XCTAssertTrue(checks.checking)
        await checks.run(checks.input(active: false, monitor: monitor), monitor: monitor)
        XCTAssertFalse(checks.checking)
    }

    func testSupersedingWindowReleasesPendingMetricsHandoff() async throws {
        let hub = RefreshHub(), dashboard = DashboardState()
        let monitor = try await connected(hub)
        var completed = false
        let pull = Task {
            await dashboard.refresh(DeviceKey("a"), monitor: monitor)
            completed = true
        }
        defer { pull.cancel() }
        try await waitUntil { dashboard.page.query != nil }
        XCTAssertTrue(dashboard.pulling)
        dashboard.window = .hour
        try await waitUntil { completed }
        XCTAssertFalse(dashboard.pulling)
        XCTAssertTrue(hub.calls.isEmpty)
    }

    func testPullWaitsForOneMetricsAttemptAcrossBothBudgetChanges() async throws {
        let hub = RefreshHub(), dashboard = DashboardState(), device = DeviceKey("a")
        let monitor = try await connected(hub)
        let page = dashboard.page
        func attach(_ budget: Int) -> Task<Void, Never> {
            Task {
                await page.load(.metrics(device, "5m", budget), monitor: monitor, repeatEvery: 15, retry: 0) { client, scope in
                    try await client.metrics(scope: scope, deviceId: "a", window: "5m", pointBudget: budget)
                }
            }
        }
        var owner = attach(240)
        defer { owner.cancel() }
        try await waitUntil { page.value != nil }
        for budget in [120, 240] {
            let inventory = Gate(), metrics = Gate()
            hub.calls.removeAll()
            hub.inventoryGate = inventory
            hub.metricsGates["a"] = metrics
            let pull = Task { await dashboard.refresh(device, monitor: monitor) }
            defer { inventory.open(); metrics.open(); pull.cancel() }
            try await waitUntil { inventory.entries == 1 }
            if budget == 120 { try await Task.sleep(for: .milliseconds(1550)) }
            XCTAssertTrue(dashboard.pulling)
            inventory.open()
            let target = ReadKey.metrics(device, "5m", budget)
            // Deliberately defer SwiftUI's replacement task until the pull has
            // returned from inventory and registered with the new page cycle.
            try await waitUntil { page.query == target || !dashboard.pulling }
            XCTAssertEqual(monitor.metricsKey(device, .fiveMinutes), target)
            XCTAssertTrue(dashboard.pulling)
            XCTAssertTrue(hub.calls.isEmpty)
            owner.cancel()
            await owner.value
            owner = attach(budget)
            try await waitUntil { metrics.entries == 1 }
            XCTAssertTrue(page.loading)
            XCTAssertTrue(dashboard.pulling)
            metrics.open()
            try await waitUntil { !dashboard.pulling }
            await pull.value
            XCTAssertFalse(page.loading)
            XCTAssertNotNil(page.value)
            XCTAssertEqual(hub.calls.map(\.budget), [budget])
        }
    }

    private func package(for updater: Updater) throws -> URL {
        let version = "999.0.\(Int.random(in: 1...Int.max))"
        let name = "guanlan-ios-v\(version).ipa"
        let url = "https://github.com/\(Updater.repository)/releases/download/v\(version)/\(name)"
        let asset = Updater.Asset(name: name, size: 3, browser_download_url: url,
                                  digest: "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        updater.release = Updater.Release(tag_name: "v" + version, version: version, prerelease: false, assets: [asset])
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("abc".utf8).write(to: file)
        addTeardownBlock {
            try? FileManager.default.removeItem(at: file)
            try? FileManager.default.removeItem(at: FileManager.default.temporaryDirectory.appendingPathComponent(name))
        }
        return file
    }

    func testDownloadSurvivesSettingsDismissalAndInactiveSceneThroughVerification() async throws {
        let monitor = try await connected(RefreshHub())
        let updater = monitor.updater
        let file = try package(for: updater)
        let transfer = Gate(), verification = Gate()
        let row = Task {
            updater.download { url in
                await transfer.wait()
                return (file, try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
            } read: { url in
                await verification.wait()
                return try Data(contentsOf: url)
            }
            try? await Task.sleep(for: .seconds(30))
        }
        defer { row.cancel(); transfer.open(); verification.open() }
        try await waitUntil { transfer.entries == 1 }
        monitor.scene(scene, active: false, needsList: false)
        row.cancel()
        await row.value
        XCTAssertEqual(updater.activity, .downloading)
        transfer.open()
        try await waitUntil { verification.entries == 1 }
        monitor.scene(scene, active: true, needsList: false)
        await updater.check(manual: false)
        monitor.scene(scene, active: false, needsList: false)
        XCTAssertNil(updater.file)
        verification.open()
        try await waitUntil { !updater.loading }
        XCTAssertEqual(transfer.entries, 1)
        XCTAssertEqual(try Data(contentsOf: XCTUnwrap(updater.file)), Data("abc".utf8))
        XCTAssertEqual(updater.state, String(localized: "Download verified"))
    }

    func testExplicitCancellationAndSignOutInterruptTheTransferAndAllowRetry() async throws {
        let monitor = try await connected(RefreshHub())
        let updater = monitor.updater
        for signOut in [false, true] {
            let file = try package(for: updater)
            let gate = Gate()
            defer { gate.open() }
            updater.download { url in
                if !signOut { await gate.wait() }
                return (file, try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
            } read: { url in
                if signOut { await gate.wait() }
                return try Data(contentsOf: url)
            }
            try await waitUntil { gate.entries == 1 }
            if signOut { await monitor.disconnect() } else { updater.cancelDownload() }
            gate.open()
            try await waitUntil { !FileManager.default.fileExists(atPath: file.path) }
            XCTAssertFalse(updater.loading)
            XCTAssertNil(updater.file)
            XCTAssertEqual(updater.state, URLError(.cancelled).localizedDescription)
        }
    }

    func testDownloadRejectsWrongDigestEvenWhenSizeMatches() async throws {
        let updater = Updater()
        let file = try package(for: updater)
        try Data("bad".utf8).write(to: file)
        updater.download { url in
            (file, try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }
        try await waitUntil { !updater.loading }
        XCTAssertNil(updater.file)
        XCTAssertEqual(updater.state, Updater.UpdateError.invalid.localizedDescription)
    }
}

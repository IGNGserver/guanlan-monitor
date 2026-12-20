import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import DeviceStateConsole

final class HubLoopbackTests: XCTestCase {
    private struct Fixture: Decodable {
        let baseURL: String
        let accessKey: String
        let deviceID: String
    }

    func testDisposableHubViewerContract() async throws {
        #if os(Linux)
        let file = ProcessInfo.processInfo.environment["GUANLAN_TEST_CONFIG"].map { URL(fileURLWithPath: $0) }
        #else
        let file = Bundle(for: Self.self).url(forResource: "Loopback", withExtension: "json")
        #endif
        guard let file else { throw XCTSkip("No disposable Hub configured for this local run") }
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: file))
        let origin = try HubAddress(fixture.baseURL, testOrigin: fixture.baseURL)
        guard origin.url.host == "127.0.0.1" else { throw HubError.invalidAddress }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let client = HubClient(testOrigin: fixture.baseURL, cacheDirectory: directory, vault: HubTestVault())
        let login = try await client.login(address: fixture.baseURL, accessKey: fixture.accessKey, remember: false)
        let first = try await client.inventory(scope: login.id)
        XCTAssertFalse(first.notModified)
        XCTAssertEqual(first.devices.map(\.deviceId), [fixture.deviceID])
        XCTAssertEqual(first.devices.first?.cpuUsagePercent, 99)

        let second = try await client.inventory(scope: login.id)
        XCTAssertTrue(second.notModified)
        XCTAssertEqual(first.devices, second.devices)
        let detail = try await client.metrics(scope: login.id, deviceId: fixture.deviceID, window: "5m")
        XCTAssertEqual(detail.device.deviceId, fixture.deviceID)
        XCTAssertEqual(detail.latest.cpuUsagePercent, 99)
        XCTAssertFalse(detail.latest.disks.isEmpty)
        XCTAssertFalse(detail.series.cpuUsagePercent.isEmpty)
        for window in ["1m", "15m", "1h", "6h", "24h", "1d", "7d", "1w", "30d", "1mo", "90d", "1y"] {
            let history = try await client.metrics(scope: login.id, deviceId: fixture.deviceID,
                                                   window: window, pointBudget: 120)
            XCTAssertEqual(history.window, window)
        }
        let summary = try await client.detail(scope: login.id, deviceId: fixture.deviceID)
        XCTAssertEqual(summary.deviceId, fixture.deviceID)
        let configuration = try await client.metricConfig(scope: login.id, deviceId: fixture.deviceID)
        XCTAssertTrue(configuration.enabledMetrics?.contains("cpuUsage") == true)
        let overview = try await client.overview(scope: login.id, window: "5m")
        XCTAssertEqual(overview.instances.map(\.deviceId), [fixture.deviceID])
        let connection = try await client.liveConnection(scope: login.id, deviceId: fixture.deviceID)
        XCTAssertEqual(connection.state, "disconnected")
        let version = try await client.version(scope: login.id)
        XCTAssertFalse(version.version.isEmpty)
        let calendar = try await client.traffic(scope: login.id, deviceId: fixture.deviceID,
                                                mode: .day, anchor: .now)
        XCTAssertTrue(calendar.cells.contains { $0.isSelected })
        XCTAssertLessThan(calendar.rangeStart, calendar.rangeEnd)
        for mode in [TrafficCalendarMode.week, .month] {
            let page = try await client.traffic(scope: login.id, deviceId: fixture.deviceID,
                                               mode: mode, anchor: calendar.anchor)
            let cell = try XCTUnwrap(page.cells.first)
            let selected = try await client.traffic(scope: login.id, deviceId: fixture.deviceID, mode: mode,
                                                   anchor: page.anchor, selectedStart: cell.rangeStart)
            XCTAssertEqual(selected.rangeStart, cell.rangeStart)
            XCTAssertEqual(selected.rangeEnd, cell.rangeEnd)
        }

        await client.logout()
        let session = await client.currentSession()
        XCTAssertNil(session)
        // The fixture also observes the clearing Set-Cookie. Check that a new
        // unauthenticated read sends no ambient cookie and actually gets 401.
        let transport = HubNetwork()
        defer { transport.invalidate() }
        let request = URLRequest(url: try origin.endpoint(["instances"]))
        let denied = try await transport.send(request)
        XCTAssertEqual(denied.status, 401)
    }
}

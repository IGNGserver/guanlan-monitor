import Foundation
import UIKit
import XCTest
@testable import DeviceStateConsole

final class MobileOverhaulTests: XCTestCase {
    func testApplicationAndWidgetCountingRemainIndependent() throws {
        struct Fixture: Decodable {
            struct Entry: Decodable {
                let key: String
                let online: Bool?
                let seen, cpu, gpuCore, vram: Double?
            }
            struct Expected: Decodable {
                let issues, affectedOnline, offline, unknown, checked: Int
            }
            let now: Double
            let devices: [Entry]
            let expected: Expected
        }
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "FleetFixture", withExtension: "json"))
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
        let now = Date(timeIntervalSince1970: fixture.now)
        let devices = fixture.devices.map { entry in
            DeviceSummary(deviceId: entry.key, hostname: entry.key,
                          status: entry.online.map { $0 ? "online" : "offline" } ?? "unknown",
                          lastSeenAt: entry.seen.map { Date(timeIntervalSince1970: $0) },
                          cpuUsagePercent: entry.cpu, gpuUsagePercent: entry.gpuCore, gpuMemoryUsagePercent: entry.vram)
        }
        let fleet = FleetHealth(devices)
        let app = AppAttention(fleet, now: now)
        XCTAssertEqual(app.count, fixture.expected.issues)
        XCTAssertEqual(app.affected.count, fixture.expected.affectedOnline)
        XCTAssertEqual(fleet.online, fixture.expected.checked)
        XCTAssertEqual(fleet.offline, fixture.expected.offline)
        XCTAssertEqual(app.affected, [devices[0].key, devices[3].key])
        XCTAssertEqual(app.byDevice[devices[1].key]?.issues.map(\.id), ["offline"])
        XCTAssertEqual(app.byDevice[devices[3].key]?.leading.id, "stale")
        XCTAssertEqual(fleet.unknown, fixture.expected.unknown)
        let legacy = fleet.projection(preferences: Preferences(scope: UUID()), checkedAt: now,
                                      attemptedAt: now, state: .ok, now: now).fleet
        XCTAssertEqual(legacy.critical + legacy.warning, legacy.affected)
        XCTAssertLessThanOrEqual(legacy.offline, legacy.critical)
        XCTAssertEqual(legacy.affected, 2)
    }

    func testScopedCountsSeparateAlertsOfflineDevicesAndUnknowns() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func device(_ id: String, _ group: String, _ status: String, cpu: Double? = nil) -> DeviceSummary {
            DeviceSummary(deviceId: id, hostname: "Lab", os: "linux", status: status, lastSeenAt: now,
                          cpuUsagePercent: cpu, memoryUsagePercent: 92, group: group)
        }
        let devices = [device("a", "A", "online", cpu: 99), device("b", "B", "online", cpu: 20),
                       device("c", "A", "offline"), device("d", "B", "offline"), device("e", "B", "offline"),
                       device("f", "B", "unknown")]
        let fleet = FleetHealth(devices)
        let attention = AppAttention(fleet, now: now)
        let readings = [devices[0].key: AttentionReading(date: now.addingTimeInterval(-180), issues: []),
                        devices[1].key: AttentionReading(date: now, issues: [])]
        func summary(_ group: String?) -> AttentionSummary {
            AttentionSummary(fleet: fleet, attention: attention, group: group, details: readings,
                             failures: [devices[1].key], now: now)
        }
        let all = summary(nil), a = summary("A"), b = summary("B")
        XCTAssertEqual([all.critical, all.warning, all.offline, all.unknown], [1, 2, 3, 1])
        XCTAssertEqual([a.critical, a.warning, a.offline, a.checked], [1, 1, 1, 1])
        XCTAssertEqual([b.critical, b.warning, b.offline, b.checked], [0, 1, 2, 0])
        XCTAssertTrue(a.complete)
        XCTAssertFalse(a.failed)
        XCTAssertTrue(b.failed)
        XCTAssertFalse(b.complete)
        XCTAssertEqual(attention.count, all.critical + all.warning)
        XCTAssertEqual(attention.affected.count, 2)
        XCTAssertEqual(Set(a.queue.compactMap { $0.device.systemName }), ["Linux"])
        XCTAssertEqual(Set(devices.map { fleet.name(of: $0) }).count, devices.count)
    }

    func testRecordTimesAndFreshnessUseIndependentBoundaries() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertEqual(RecordTime(nil, now: now), .missing)
        XCTAssertEqual(RecordTime(now.addingTimeInterval(30), now: now), .recent)
        XCTAssertEqual(RecordTime(now.addingTimeInterval(31), now: now), .future)
        for age in [180, 181, 299, 300] {
            let date = now.addingTimeInterval(-Double(age))
            let sample = DeviceSummary(deviceId: "sample", hostname: "Sample", status: "online", lastSeenAt: date)
            XCTAssertEqual(sample.hasRecentReport(at: now), age < 300)
            XCTAssertEqual(AppAttention(FleetHealth([sample]), now: now).count, age > 180 ? 1 : 0)
            XCTAssertEqual(AttentionReading(date: date, issues: []).isFresh(at: now), age <= 180)
        }
    }

    @MainActor func testOfflineSymbolAndFallback() {
        XCTAssertNotNil(UIImage(systemName: WidgetStatus.offline.symbol))
        XCTAssertNotNil(UIImage(systemName: "minus.circle"))
        XCTAssertEqual(WidgetStatus.offline.symbol, UIImage(systemName: "network.slash") == nil ? "minus.circle" : "network.slash")
    }

    func testStaleBoundaryAndInvalidLimits() {
        let now = Date()
        let device = DeviceSummary(deviceId: "lab", hostname: "A", status: "online",
                                   lastSeenAt: now.addingTimeInterval(-180), gpuMemoryUsagePercent: 101)
        XCTAssertEqual(AppAttention(FleetHealth([device]), now: now).count, 0)
        XCTAssertEqual(AttentionReading.limits(role: "gpu", high: 0, critical: 255).0, 83)
        XCTAssertEqual(AttentionReading.limits(role: "disk", high: 45, critical: 59).1, 59)
        XCTAssertEqual(AttentionReading.limits(role: "cpu", high: 95, critical: 85).1, 100)
    }

    @MainActor func testGroupFilterAndDashboardSurviveFold() {
        let a = DeviceSummary(deviceId: "a", hostname: "A", os: "Linux", status: "online", cpuUsagePercent: 20, group: "Lab")
        let b = DeviceSummary(deviceId: "b", hostname: "B", os: "Linux", status: "online", cpuUsagePercent: 90, group: "Lab")
        let fleet = FleetHealth([a, b])
        let router = WindowRouter()
        router.search = "LINUX"
        router.order = .cpu
        router.compare("Lab")
        let groups = router.groups(in: fleet, preferences: Preferences(scope: UUID()), affected: [b.key])
        XCTAssertEqual(groups.first?.devices.map(\.key), [b.key, a.key])
        let dashboard = router.investigation.dashboard(for: a.key)
        dashboard.window = .hour
        let date = Date()
        dashboard.cursor = date
        dashboard.expandedMetric = .memory
        for layout in [WorkspaceLayout.triple, .double, .compact, .triple] {
            let old = router.layoutRevision
            router.resize(to: layout)
            router.selectDevice(b.key, in: .devices, revision: old)
            XCTAssertNil(router.currentDestination)
            XCTAssertEqual(router.compareGroup, "Lab")
            XCTAssertEqual(router.investigation.dashboard(for: a.key).cursor, date)
            XCTAssertEqual(router.investigation.dashboard(for: a.key).expandedMetric, .memory)
        }
        XCTAssertNil(WindowRouter().investigation.dashboard(for: a.key).cursor)
    }

    @MainActor func testRemovedGroupPreservesDeviceRouteAndIndependentWindowFilters() {
        let router = WindowRouter()
        router.setDirectory(.group("Lab"))
        router.attentionGroup = "Lab"
        router.compare("Lab")
        router.show(.device(DeviceKey("a")))
        router.collapsedGroups = ["Lab", "Office"]
        router.status = .online
        router.retainGroups(["Office"])
        XCTAssertNil(router.compareGroup)
        XCTAssertNil(router.attentionGroup)
        XCTAssertEqual(router.filter, .all)
        XCTAssertEqual(router.status, .online)
        XCTAssertEqual(router.collapsedGroups, ["Office"])
        XCTAssertEqual(router.currentDestination, .device(DeviceKey("a")))
    }

    func testDetailRulesUseSmartFlagsEvenWhenRemainingLifeIsHealthy() throws {
        let wire = #"""
        {
          "device":{"deviceId":"lab","hostname":"Sample","status":"online","os":"test"},
          "status":"online","window":"5m",
          "rangeStart":"2026-01-01T04:30:00Z","rangeEnd":"2026-01-01T04:35:00Z",
          "latest":{
            "disks":[{"id":"d","name":"Disk","mountPoint":"/","healthStatus":"bad","healthPercent":82}],
            "storagePools":[{"id":"p","name":"Thin","kind":"thin","active":false,"metadataPercent":92}],
            "temperatureSensors":[{"id":"s","source":"test","rawName":"probe","role":"drive","currentC":44,
                                    "alarm":true,"status":"valid","confidence":"direct"}]
          },
          "series":{}
        }
        """#
        let response = try HubJSON.decode(MetricsResponse.self, from: Data(wire.utf8))
        let reading = AttentionReading.evaluate(response, at: response.rangeEnd)
        XCTAssertEqual(Set(reading.issues.map(\.id)), ["sensor.s", "smart.d", "inactive.p", "meta.p"])
        XCTAssertEqual(Set(reading.issues.filter { $0.severity == .critical }.map(\.id)), ["smart.d", "meta.p"])
        XCTAssertTrue(reading.isFresh(at: response.rangeEnd.addingTimeInterval(180)))
        XCTAssertFalse(reading.isFresh(at: response.rangeEnd.addingTimeInterval(181)))
    }

    func testInstalledAndSubscribedUpdateChannelsAreIndependent() {
        XCTAssertEqual(Updater.subscription(nil, installed: "test"), "preview")
        XCTAssertEqual(Updater.subscription("stable", installed: "test"), "stable")
        XCTAssertEqual(Updater.subscription("prerelease", installed: "stable"), "preview")
        XCTAssertEqual(Updater.subscription("other", installed: "test"), "stable")
    }
}

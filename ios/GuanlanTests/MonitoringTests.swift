import Foundation
import XCTest
@testable import DeviceStateConsole

final class MonitoringTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    func testOneConcernPerDeviceAndOfflineSuppressesHistoricalReasons() {
        var devices = (1...12).map { DeviceSummary(deviceId: "node-\($0)", hostname: "Node", status: "online") }
        devices[0].cpuUsagePercent = 91
        devices[0].diskUsagePercent = 96
        devices[1] = DeviceSummary(deviceId: "away", hostname: "Away", status: "offline", cpuUsagePercent: 100)
        let health = FleetHealth(devices)
        XCTAssertEqual(health.online, 11)
        XCTAssertEqual(health.offline, 1)
        XCTAssertEqual(health.concerns.map(\.id), [devices[1].key, devices[0].key])
        XCTAssertEqual(health.critical, 2)
        XCTAssertEqual(health.concerns.first?.issues.map(\.id), ["offline"])
        XCTAssertEqual(health.concerns.last?.issues.map(\.id), ["disk", "cpu"])
        XCTAssertEqual(health.name(of: devices[0]), "Node · node-1")
    }

    func testInclusiveThresholdsUnknownStatesAndInvalidReadings() {
        var device = DeviceSummary(deviceId: "x", hostname: "", status: "online")
        var rules = Thresholds()
        func severity(_ usage: Double) -> WidgetSeverity? {
            device.cpuUsagePercent = usage
            return HealthIssue.evaluate(device, thresholds: rules).first?.severity
        }
        XCTAssertNil(severity(89.99))
        XCTAssertEqual(severity(90), .warning)
        XCTAssertEqual(severity(98), .critical)
        XCTAssertNil(severity(.infinity))
        XCTAssertNil(severity(101))
        rules[.cpu] = Threshold(warning: 80, critical: 90)
        XCTAssertEqual(severity(90), .critical)
        rules[.cpu] = Threshold(warning: 90, critical: 80)
        XCTAssertEqual(severity(90), .warning)
        device.unavailableMetrics = ["cpuUsage"]
        XCTAssertNil(severity(100))
        let unknown = DeviceSummary(deviceId: "X", hostname: "", status: "future", diskUsagePercent: 100)
        let health = FleetHealth([device, unknown])
        XCTAssertEqual(health.unknown, 1)
        XCTAssertTrue(health.concerns.isEmpty)
        XCTAssertFalse(health.hasReadings)
        XCTAssertNotEqual(DeviceKey("é"), DeviceKey("e\u{301}"))
    }

    func testPinsArePrivateUntilSharedAndRevocationRetiresRoutes() throws {
        var prefs = Preferences(scope: UUID())
        let device = DeviceSummary(deviceId: "private-id", hostname: "private-host", status: "online",
                                   lastSeenAt: now, cpuUsagePercent: 98)
        let other = DeviceSummary(deviceId: "other-id", hostname: "", status: "offline",
                                  lastSeenAt: now, cpuUsagePercent: 100)
        let health = FleetHealth([device, other])
        func snapshot(_ age: Double = 0) -> WidgetProjection {
            health.projection(preferences: prefs, checkedAt: now, attemptedAt: now, state: .ok,
                              now: now.addingTimeInterval(age))
        }
        for key in [device.key, other.key] {
            prefs.togglePin(key)
            prefs.share(key, enabled: true)
        }
        XCTAssertTrue(snapshot().pins.isEmpty)
        prefs.setVisibility(.pins)
        XCTAssertTrue(snapshot().pins.isEmpty)
        prefs.share(device.key, enabled: true)
        prefs.share(other.key, enabled: true)
        let first = try XCTUnwrap(snapshot().pins.first)
        XCTAssertEqual(first.readings.cpu?.value, 98)
        XCTAssertNil(snapshot().pins.last?.readings.cpu)
        XCTAssertNil(snapshot(300).pins.first?.readings.cpu)
        XCTAssertNil(snapshot(-1).pins.first?.readings.cpu)
        let text = String(decoding: try JSONEncoder().encode(snapshot().pins), as: UTF8.self)
        for marker in [device.deviceId, device.hostname, other.deviceId, prefs.scope.uuidString] {
            XCTAssertFalse(text.contains(marker))
        }
        prefs.pins.reverse()
        XCTAssertEqual(snapshot().pins.last, first)
        XCTAssertEqual(prefs.resolve(first.reference), device.key)
        XCTAssertTrue(FleetHealth([other]).projection(preferences: prefs, checkedAt: now, attemptedAt: nil,
                      state: .ok, now: now).pins.allSatisfy { $0.reference != first.reference })
        prefs.setVisibility(.summary)
        XCTAssertNil(prefs.resolve(first.reference))
        prefs.setVisibility(.pins)
        prefs.share(device.key, enabled: true)
        XCTAssertNotEqual(snapshot().pins.first?.reference, first.reference)
    }

    func testPrivatePreferencesAreScopedAndClearable() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = PreferenceStore(directory: root)
        var prefs = Preferences(scope: UUID())
        prefs.togglePin(DeviceKey("local"))
        try store.save(prefs, whenLocked: false)
        XCTAssertEqual(store.load(for: prefs.scope), prefs)
        XCTAssertTrue(store.load(for: UUID()).pins.isEmpty)
        store.clear()
        XCTAssertTrue(store.load(for: prefs.scope).pins.isEmpty)
    }

    func testTraceReplacesCurrentBucketPreservesExtremaAndSplitsGaps() {
        var points = (0..<1_000).map { SamplePoint(timestamp: now.addingTimeInterval(Double($0)), value: 42) }
        points.append(SamplePoint(timestamp: points[200].timestamp, value: 99))
        points.append(SamplePoint(timestamp: points[300].timestamp, value: 3))
        points.append(SamplePoint(timestamp: points[999].timestamp, value: 77))
        points.append(SamplePoint(timestamp: now.addingTimeInterval(2_000), value: 56))
        let trace = Trace(id: "a", name: "A", points: points, budget: 100)
        XCTAssertEqual(trace.runs.count, 2)
        XCTAssertEqual(trace.minimum, 3)
        XCTAssertEqual(trace.maximum, 99)
        let first = trace.runs.first?.points ?? []
        XCTAssertEqual(first.last?.value, 77)
        XCTAssertTrue(first.contains { $0.value == 99 })
        XCTAssertTrue(first.contains { $0.value == 3 })
        XCTAssertLessThanOrEqual(first.count, 100)
        XCTAssertEqual(Set(first.map(\.timestamp)).count, first.count)
    }

    func testCalendarUsesMondayAndHubMidnightAcrossTimeZones() throws {
        let monday = try Date.ISO8601FormatStyle().parse("2026-01-04T16:00:00Z")
        let query = TrafficQuery(mode: .week, anchor: monday.addingTimeInterval(1), selectedStart: monday)
        XCTAssertEqual(query.anchor, monday)
        XCTAssertEqual(TrafficQuery.calendar.dateInterval(of: .weekOfYear, for: monday)?.start, monday)
        let previous = query.page(-1)
        XCTAssertNil(previous.selectedStart)
        XCTAssertEqual(previous.anchor, try Date.ISO8601FormatStyle().parse("2025-11-30T16:00:00Z"))
        XCTAssertEqual(TrafficQuery(mode: .month, anchor: monday).page(1).anchor,
                       try Date.ISO8601FormatStyle().parse("2026-12-31T16:00:00Z"))
        XCTAssertEqual(["1d", "1w", "1mo"].compactMap(HistoryWindow.init(wire:)), [.day, .week, .month])
        for window in HistoryWindow.allCases { XCTAssertEqual(HistoryWindow(wire: window.rawValue), window) }
    }

    func testCollectorAndInstanceOverridesAreRespected() throws {
        let data = Data("""
        {"device":{"deviceId":"x","hostname":"x","os":"linux","status":"online"},"status":"online","window":"1h",
         "rangeStart":"2026-01-01T00:00:00Z","rangeEnd":"2026-01-01T01:00:00Z",
         "enabledDeviceIds":{"cpu":["A"]},"instanceMetricConfig":{"A":["cpuUsage"]},
         "enabledMetrics":["cpuUsage","cpuTemperature","memoryUsage"],
         "provenance":{"metricQuality":{"cpuUsage":{"state":"derived"},"memoryUsage":{"state":"stale"}}},
         "latest":{},"series":{}}
        """.utf8)
        let report = try HubJSON.decode(MetricsResponse.self, from: data)
        XCTAssertEqual(report.condition("cpuUsage", instance: "A", block: .cpu), .derived)
        XCTAssertEqual(report.condition("cpuUsage", instance: "a", block: .cpu), .disabled)
        XCTAssertEqual(report.condition("cpuTemperature", instance: "A", block: .cpu), .disabled)
        XCTAssertEqual(report.condition("memoryUsage"), .stale)
        XCTAssertEqual(report.condition("fanSpeed"), .disabled)
    }

    func testLiveRejectsDuplicatesLateRepliesAndInvalidRateBaselines() throws {
        var buffer = LiveBuffer()
        func append(_ tick: Int, _ rx: Int, session: String = "a", engine: String = "engine",
                    elapsed: Double = 0) throws -> Bool {
            let clock = now.addingTimeInterval(Double(tick))
            let time = HubJSON.timestamp(clock)
            let data = Data("""
            {"deviceId":"x","sessionId":"\(session)","requestId":"\(tick)","topic":"docker","receivedAt":"\(time)",
             "data":{"observedAt":"\(time)","engineId":"\(engine)","totalCount":1,"truncated":false,
             "items":[{"id":"one","name":"demo","image":"sample","state":"running","status":"ok","networkRxBytes":\(rx)}]}}
            """.utf8)
            let sample = try HubJSON.decode(LiveSnapshot.self, from: data)
            return buffer.accept(sample, for: DeviceKey("x"), topic: .docker, session: session,
                                 started: clock.addingTimeInterval(-elapsed), now: clock, interval: 2)
        }
        XCTAssertTrue(try append(1, 10))
        XCTAssertFalse(try append(1, 111))
        XCTAssertTrue(try append(3, 30))
        XCTAssertEqual(buffer.rates["one"]?.rx, 10)
        XCTAssertFalse(try append(2, 20))
        XCTAssertFalse(try append(4, 40, elapsed: 7))
        XCTAssertTrue(try append(5, 1))
        XCTAssertNil(buffer.rates["one"]?.rx)
        XCTAssertTrue(try append(6, 70, engine: "new"))
        XCTAssertTrue(buffer.rates.isEmpty)
        XCTAssertTrue(try append(7, 80, session: "b", engine: "new"))
        XCTAssertTrue(buffer.rates.isEmpty)
        XCTAssertTrue(buffer.expired(at: now.addingTimeInterval(13), interval: 1))
        buffer.suspend()
        XCTAssertEqual(buffer.last?.requestId, "7")
        XCTAssertTrue(buffer.expired(at: now.addingTimeInterval(8), interval: 1))
        XCTAssertTrue(try append(8, 90, session: "b", engine: "new"))
        XCTAssertTrue(buffer.rates.isEmpty)
        XCTAssertFalse(buffer.suspended)
        XCTAssertTrue(try append(9, 100, session: "b", engine: "new"))
        XCTAssertEqual(buffer.rates["one"]?.rx, 10)
        let trace = buffer.traceID
        XCTAssertTrue(try append(15, 160, session: "b", engine: "new", elapsed: 6))
        XCTAssertTrue(buffer.rates.isEmpty)
        XCTAssertNotEqual(buffer.traceID, trace)
        XCTAssertTrue(try append(16, 170, session: "b", engine: "new"))
        XCTAssertEqual(buffer.rates["one"]?.rx, 10)
    }
}

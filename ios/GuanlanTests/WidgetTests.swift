import Foundation
import XCTest
@testable import DeviceStateConsole

private let reference = "7QF4mL8Zq2pT6sN9vK1zXw"
private let secondReference = "b5Qcb9KEm7bRiLKwBtCASQ"
private let date = Date(timeIntervalSince1970: 1_800_000_000)

private func pin(_ number: Int = 1, value: Double = 96) -> WidgetPin {
    .init(reference: number == 1 ? reference : secondReference, label: number,
          status: .online, reportedAt: date, reason: .disk, severity: .critical,
          readings: .init(disk: .init(value: value, observedAt: date)))
}

private func projection(_ pins: [WidgetPin] = [pin()], state: WidgetRefreshState = .ok) -> WidgetProjection {
    .init(checkedAt: date, lastAttemptAt: date, refreshState: state,
          fleet: .init(total: 12, online: 11, offline: 1, unknown: 0, affected: 3, critical: 3, warning: 0),
          pins: pins)
}

private func snapshot(_ input: WidgetProjection = projection()) -> WidgetSnapshot {
    .init(version: 1, revision: 1, visibility: .pins, checkedAt: input.checkedAt, publishedAt: date,
          staleAt: date.addingTimeInterval(900), hideAt: date.addingTimeInterval(3600),
          lastAttemptAt: input.lastAttemptAt, refreshState: input.refreshState,
          fleet: input.fleet, pins: input.pins, sample: nil)
}

final class WidgetTests: XCTestCase {
    func testAllowlistIsRecursiveAndRejectsMalformedData() throws {
        let value = snapshot()
        let bytes = try value.data()
        XCTAssertEqual(try WidgetSnapshot.decode(bytes), value)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        XCTAssertEqual(Set(json.keys), [
            "version", "revision", "visibility", "checkedAt", "publishedAt", "staleAt",
            "hideAt", "lastAttemptAt", "refreshState", "fleet", "pins"
        ])
        let pinJSON = try XCTUnwrap((json["pins"] as? [[String: Any]])?.first)
        XCTAssertEqual(Set(pinJSON.keys), [
            "reference", "label", "status", "reportedAt", "reason", "severity", "readings"
        ])
        let readings = try XCTUnwrap(pinJSON["readings"] as? [String: Any])
        XCTAssertEqual(Set(readings.keys), ["cpu", "memory", "disk", "gpu"])
        XCTAssertTrue(readings["cpu"] is NSNull)
        let disk = try XCTUnwrap(readings["disk"] as? [String: Any])
        XCTAssertEqual(Set(disk.keys), ["value", "observedAt"])
        let fleet = try XCTUnwrap(json["fleet"] as? [String: Any])
        XCTAssertEqual(Set(fleet.keys), ["total", "online", "offline", "unknown", "affected", "critical", "warning"])
        for (key, unknown) in ["version": 2, "unexpected": 1, "revision": -1] {
            var invalid = json
            invalid[key] = unknown
            XCTAssertThrowsError(try WidgetSnapshot.decode(JSONSerialization.data(withJSONObject: invalid)))
        }
        var withSecret = json
        var contaminatedPin = pinJSON
        contaminatedPin["hostname"] = "synthetic-private-name"
        withSecret["pins"] = [contaminatedPin]
        XCTAssertThrowsError(try WidgetSnapshot.decode(JSONSerialization.data(withJSONObject: withSecret)))
        XCTAssertThrowsError(try WidgetSnapshot.decode(Data(count: WidgetSnapshot.byteLimit + 1)))
        XCTAssertThrowsError(try WidgetSnapshot.decode(Data(bytes.dropLast())))
        XCTAssertThrowsError(try snapshot(projection([pin(), pin()])).data())
        XCTAssertThrowsError(try snapshot(projection([pin(value: .nan)])).data())
        XCTAssertThrowsError(try snapshot(projection([pin(value: 101)])).data())
    }

    func testTimelineSeparatesObservationAgeFromHubAge() {
        let schedule = WidgetSchedule.make(snapshot(), selection: .device(reference: reference, panel: .disk), now: date)
        XCTAssertEqual(schedule.frames.map { $0.date.timeIntervalSince(date) }, [0, 300, 900, 3600])
        guard schedule.frames.count == 4 else { return }
        let first = schedule.frames[0]
        XCTAssertEqual(first.route, .device(reference: reference, panel: .disk))
        XCTAssertEqual(first.content, .device(pin(), .disk))
        let aged = schedule.frames[1]
        XCTAssertEqual(aged.freshness, .current)
        guard case .device(let device, _) = aged.content else { return XCTFail("Expected a device") }
        XCTAssertNil(device.readings.disk)
        XCTAssertEqual(aged.checkedAt, date)
        XCTAssertEqual(schedule.frames[2].freshness, .stale)
        XCTAssertEqual(schedule.frames[3].content, .prompt(.expired))
        let expired = WidgetSchedule.make(snapshot(), selection: .fleet, now: date.addingTimeInterval(4000))
        XCTAssertEqual(expired.frames.first?.content, .prompt(.expired))
        XCTAssertEqual(expired.frames.first?.route, .attention)
        let clock = WidgetSchedule.make(snapshot(), selection: .fleet, now: date.addingTimeInterval(-1))
        XCTAssertEqual(clock.frames.first?.content, .prompt(.clock))
        let failed = WidgetSchedule.make(snapshot(projection(state: .unreachable)), selection: .fleet, now: date)
        XCTAssertEqual(failed.frames.first?.freshness, .lastKnown)
        guard case .fleet(let fleet, let pins) = failed.frames.first?.content else { return XCTFail("Expected fleet") }
        XCTAssertEqual(fleet.online, 11)
        XCTAssertNil(pins.first?.readings.disk)
    }

    func testExplicitChoiceNeverFallsBackToAnotherPin() {
        let selection = WidgetSelection.device(reference: secondReference, panel: .cpu)
        let both = snapshot(projection([pin(), pin(2)]))
        XCTAssertEqual(selection.pins(in: both), [pin(2)])
        XCTAssertEqual(WidgetSelection.device(reference: nil, panel: .summary).pins(in: both), [pin()])
        let removed = WidgetSchedule.make(snapshot(), selection: selection, now: date)
        XCTAssertEqual(removed.frames.first?.content, .prompt(.removed))
        XCTAssertEqual(removed.frames.first?.route, .settings)
        let absent = WidgetSchedule.read(.fleet, file: .unavailable, now: date)
        XCTAssertEqual(absent.frames.first?.content, .prompt(.unavailable))
    }

    func testReloadsOnlyForChangedWidgetKinds() {
        let previous = snapshot(projection([pin(), pin(2)]))
        let changed = snapshot(projection([pin(), pin(2, value: 99)]))
        XCTAssertEqual(previous.changedKinds(since: nil), WidgetKind.allCases)
        XCTAssertEqual(changed.changedKinds(since: previous), [.fleet, .device])
        XCTAssertEqual(changed.changedKinds(since: changed), [])
        let summary = snapshot(projection([]))
        let failure = snapshot(projection([], state: .unreachable))
        XCTAssertEqual(summary.changedKinds(since: changed), WidgetKind.allCases)
        XCTAssertEqual(failure.changedKinds(since: summary), [.fleet])
    }

    func testRestrictedRoutes() throws {
        let routes: [WidgetRoute] = [.fleet, .attention, .settings] +
            WidgetPanel.allCases.map { .device(reference: reference, panel: $0) }
        for route in routes { XCTAssertEqual(WidgetRoute(url: route.url), route) }
        XCTAssertTrue(WidgetRoute.validReference(WidgetRoute.newReference()))
        let device = "guanlan://device/" + reference
        for raw in ["http://fleet", "guanlan://login", "guanlan://user@fleet", "guanlan://fleet:80",
                    "guanlan://attention?name=private", "guanlan://settings/widgets#test",
                    device + "/live", device + "/gpu#", device + "/disk/extra", device + "/%2fdisk",
                    device + "/../disk", device + "/disk?key=secret", "guanlan://device/name/cpu"] {
            XCTAssertNil(WidgetRoute(url: try XCTUnwrap(URL(string: raw))))
        }
    }

    func testPublisherClearsPendingWorkAndNeverReplaysAnOldAccount() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = WidgetFile.group(folder.appendingPathComponent("widget-v1.json"))
        let publisher = WidgetPublisher(resolve: { file }, clock: { date }, reload: { _ in })
        let start = await publisher.clear(generation: 1)
        XCTAssertEqual(start, .ready)
        let first = await publisher.publish(projection(), visibility: .pins, generation: 1)
        XCTAssertEqual(first, .published(1))
        XCTAssertEqual(try file.read()?.pins.first?.readings.disk?.value, 96)
        let later = await publisher.publish(projection([pin(value: 97)]), visibility: .pins, generation: 1)
        XCTAssertEqual(later, .published(1))
        let flushed = await publisher.flush()
        XCTAssertEqual(flushed, .published(2))
        XCTAssertEqual(try file.read()?.pins.first?.readings.disk?.value, 97)
        _ = await publisher.publish(projection(), visibility: .pins, generation: 1)
        _ = await publisher.clear(generation: 2)
        _ = await publisher.flush()
        _ = await publisher.publish(projection(), visibility: .pins, generation: 1, force: true)
        XCTAssertNil(try file.read())

        _ = await publisher.publish(projection(), visibility: .summary, generation: 2)
        XCTAssertEqual(try file.read()?.pins, [])
        _ = await publisher.clear(generation: 3)
        _ = await publisher.proveSharing(generation: 4)
        let proof = try XCTUnwrap(file.read())
        _ = await publisher.proveSharing(generation: 5)
        let second = try XCTUnwrap(file.read())
        XCTAssertEqual(second.sample, true)
        XCTAssertNotEqual(second.fleet.affected, proof.fleet.affected)
        XCTAssertGreaterThan(second.revision, proof.revision)
        _ = await publisher.clear(generation: 6)
        XCTAssertNil(try file.read())
    }

    func testCleanupWithoutGroupDoesNotReloadTimelines() async {
        for file in [WidgetFile.appOnly, .unavailable] {
            let publisher = WidgetPublisher(resolve: { file }, reload: { _ in
                XCTFail("No shared timeline is available")
            })
            let status = await publisher.clear(generation: 2)
            XCTAssertEqual(status, file == .appOnly ? .appOnly : .unavailable)
        }
    }

    func testInvalidWriteAndAbsentGroupProduceNoReadings() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = WidgetFile.group(folder.appendingPathComponent("widget-v1.json"))
        let publisher = WidgetPublisher(resolve: { file }, clock: { date }, reload: { _ in })
        _ = await publisher.publish(projection(), visibility: .pins, generation: 1)
        let invalid = await publisher.publish(projection([pin(), pin()]), visibility: .pins, generation: 2)
        XCTAssertEqual(invalid, .invalid)
        XCTAssertNil(try file.read())
        let denied = WidgetPublisher(resolve: { .unavailable }, clock: { date }, reload: { _ in })
        let deniedStatus = await denied.publish(projection(), visibility: .pins, generation: 1)
        XCTAssertEqual(deniedStatus, .unavailable)
        let fallback = WidgetPublisher(resolve: { .appOnly }, clock: { date }, reload: { _ in })
        let fallbackStatus = await fallback.publish(projection(), visibility: .pins, generation: 1)
        XCTAssertEqual(fallbackStatus, .appOnly)
    }
}

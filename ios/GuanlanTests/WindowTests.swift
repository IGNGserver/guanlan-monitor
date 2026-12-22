import XCTest
@testable import DeviceStateConsole

final class WindowTests: XCTestCase {
    @MainActor
    func testOverviewModesAndSettingsKeepPathsSeparate() async {
        let router = WindowRouter()
        router.restoreArea("devices")
        router.show(.live(DeviceKey("one")))
        router.area = .attention
        router.openSettings(.widgets)
        XCTAssertNil(router.currentDestination)
        router.area = .overview
        XCTAssertEqual(router.selection, .devices)
        XCTAssertEqual(router.currentDestination, .live(DeviceKey("one")))
        router.restoreArea("fleet")
        XCTAssertNil(router.currentDestination)
        XCTAssertEqual(router.restoredArea, "fleet")
    }

    @MainActor
    func testThreeIndependentStacksAndTwoWindows() async {
        let first = WindowRouter()
        let second = WindowRouter()
        let key = DeviceKey("Mac")
        first.show(.history(key, .cpu))
        first.sidebarItem = .directory(.group("Studio"))
        first.search = "Mac"
        first.show(.device(key))
        first.push(.traffic(key))
        XCTAssertEqual(first.selection, .devices)
        XCTAssertEqual(first.paths[.devices], [.device(key), .traffic(key)])
        XCTAssertEqual(first.currentDestination, .traffic(key))
        first.selection = .attention
        first.show(.history(key, .disk))
        first.selection = .devices
        XCTAssertEqual(first.sidebarItem, .directory(.group("Studio")))
        XCTAssertEqual(first.search, "Mac")
        XCTAssertEqual(first.currentDestination, .traffic(key))
        first.selection = .fleet
        XCTAssertEqual(first.currentDestination, .history(key, .cpu))
        first.openSettings(.widgets)
        XCTAssertEqual(first.settingsPath, [.widgets])
        XCTAssertTrue(first.showingSettings)
        XCTAssertFalse(second.showingSettings)
        XCTAssertNil(second.currentDestination)
        XCTAssertEqual(second.filter, .all)
        XCTAssertEqual(second.search, "")
    }

    @MainActor
    func testWidgetTapsNeverResolveByDisplayName() async throws {
        let router = WindowRouter()
        let lower = DeviceSummary(deviceId: "nas", hostname: "Storage", status: "online")
        let upper = DeviceSummary(deviceId: "NAS", hostname: "Storage", status: "online")
        let inventory = FleetHealth([lower, upper])
        var preferences = Preferences(scope: UUID())
        preferences.togglePin(upper.key)
        preferences.setVisibility(.pins)
        preferences.share(upper.key, enabled: true)
        let id = try XCTUnwrap(preferences.pins.first?.slot?.reference)
        let link = WidgetRoute.device(reference: id, panel: .disk)

        router.open(link, preferences: preferences, fleet: inventory)
        XCTAssertEqual(router.selection, .devices)
        XCTAssertEqual(router.currentDestination, .history(upper.key, .disk))
        XCTAssertFalse(router.missingDevice)
        router.open(.attention, preferences: preferences, fleet: inventory)
        XCTAssertEqual(router.selection, .attention)
        XCTAssertNil(router.currentDestination)
        router.open(link, preferences: preferences, fleet: FleetHealth([lower]))
        XCTAssertTrue(router.missingDevice)
        XCTAssertNil(router.currentDestination)
        router.missingDevice = false
        preferences.setVisibility(.summary)
        router.open(link, preferences: preferences, fleet: inventory)
        XCTAssertTrue(router.missingDevice)
        XCTAssertNil(router.currentDestination)
    }
}

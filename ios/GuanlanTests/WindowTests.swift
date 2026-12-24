import XCTest
@testable import DeviceStateConsole

final class WindowTests: XCTestCase {
    @MainActor
    func testReturnToTrendsOnlyClosesTheActiveSplitRoot() {
        let router = WindowRouter()
        let device = Destination.device(DeviceKey("a"))
        router.paths[.attention] = [device]
        router.resize(to: .double)
        router.show(device)
        let revision = router.layoutRevision
        router.returnToTrends(tab: .attention, revision: revision)
        XCTAssertEqual(router.currentDestination, device)
        router.returnToTrends(tab: .fleet, revision: revision)
        XCTAssertNil(router.currentDestination)
        XCTAssertEqual(router.paths[.attention], [device])
        router.compare("Group")
        router.show(device)
        router.returnToTrends(tab: .devices, revision: revision)
        XCTAssertNil(router.currentDestination)
        XCTAssertEqual(router.compareGroup, "Group")
        router.resize(to: .compact)
        router.show(device)
        router.returnToTrends(tab: .devices, revision: revision)
        XCTAssertEqual(router.currentDestination, device)
    }

    @MainActor
    func testResizeRejectsStaleBindingsAndPreservesInvestigation() async {
        let router = WindowRouter()
        let key = DeviceKey("a")
        let chart = Destination.history(key, .cpu)
        router.setDirectory(.pinned)
        router.scrollAnchors[.devices] = key
        router.search = "group"
        router.show(.device(key))
        router.push(chart)
        let date = Date()
        router.investigation.history[chart] = HistorySelection(window: .day, cursor: date)
        var table = ProcessTableState()
        table.selection = "row"
        table.sort = [KeyPathComparator(\LiveProcess.pid)]
        router.investigation.processTables[key] = table
        for layout in [WorkspaceLayout.double, .triple, .compact, .double] {
            let previous = router.layoutRevision
            router.resize(to: layout)
            router.updatePath([], tab: .devices, revision: previous)
            router.selectDevice(key, in: .devices, revision: router.layoutRevision)
            router.selectDevice(nil, in: .devices, revision: router.layoutRevision)
            XCTAssertEqual(router.currentDestination, chart)
            XCTAssertEqual(router.search, "group")
            XCTAssertEqual(router.filter, .pinned)
            XCTAssertEqual(router.scrollAnchors[.devices], key)
            XCTAssertEqual(router.investigation.history[chart]?.cursor, date)
            XCTAssertEqual(router.investigation.processTables[key]?.selection, "row")
            XCTAssertEqual(router.investigation.processTables[key]?.sort, table.sort)
        }
        router.toggleSidebar()
        XCTAssertEqual(router.columns, .all)
        router.navigate(to: .settings)
        XCTAssertNil(router.currentDestination)
        router.navigate(to: .overview)
        XCTAssertEqual(router.currentDestination, chart)
        router.selectDevice(DeviceKey("b"), in: .devices, revision: router.layoutRevision)
        XCTAssertEqual(router.currentDestination, .device(DeviceKey("b")))
    }

    @MainActor
    func testColumnPreferenceAndPausedLiveViewAreWindowLocal() async {
        let router = WindowRouter()
        let key = DeviceKey("a")
        let cursor = Date()
        router.resize(to: .triple)
        router.setDirectory(.group("Studio"))
        router.show(.live(key))
        router.investigation.live[key] = LivePreferences(paused: true, cursor: cursor)
        router.setColumns(.detailOnly, revision: router.layoutRevision)
        router.resize(to: .compact)
        router.resize(to: .double)
        XCTAssertEqual(router.columns, .detailOnly)
        XCTAssertEqual(router.currentDestination, .live(key))
        XCTAssertEqual(router.investigation.live[key]?.paused, true)
        XCTAssertEqual(router.investigation.live[key]?.cursor, cursor)
        router.openSettings(.widgets)
        XCTAssertEqual(router.columns, .doubleColumn)
        router.resize(to: .triple)
        XCTAssertEqual(router.settingsPath, [.widgets])
        router.navigate(to: .overview)
        XCTAssertEqual(router.filter, .group("Studio"))
        XCTAssertEqual(router.currentDestination, .live(key))
        router.setColumns(.detailOnly, revision: router.layoutRevision)
        router.find()
        XCTAssertTrue(router.searching)
        XCTAssertEqual(router.columns, .doubleColumn)
        XCTAssertTrue(router.paths[.devices]?.isEmpty == true)
        XCTAssertNil(WindowRouter().investigation.live[key])
    }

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

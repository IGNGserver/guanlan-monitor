import SwiftUI

enum Destination: Hashable {
    case device(DeviceKey)
    case history(DeviceKey, Resource)
    case traffic(DeviceKey)
    case live(DeviceKey)

    var deviceKey: DeviceKey {
        switch self {
        case .device(let key), .history(let key, _), .traffic(let key), .live(let key): key
        }
    }
}

enum WorkspaceArea: Hashable { case overview, attention, settings }

enum CollectionTab: String, CaseIterable {
    case fleet, devices, attention

    var label: String {
        switch self {
        case .fleet: String(localized: "Fleet")
        case .devices: String(localized: "Devices")
        case .attention: String(localized: "Attention")
        }
    }

    var symbol: String {
        switch self {
        case .fleet: "rectangle.3.group"
        case .devices: "desktopcomputer"
        case .attention: "exclamationmark.triangle"
        }
    }
}

enum DirectoryFilter: Hashable {
    case all, pinned, attention, ungrouped, group(String)

    var label: String {
        switch self {
        case .all: CollectionTab.devices.label
        case .pinned: String(localized: "Pinned")
        case .attention: String(localized: "Attention")
        case .ungrouped: String(localized: "Ungrouped")
        case .group(let name): name
        }
    }
}

enum SidebarItem: Hashable {
    case tab(CollectionTab)
    case directory(DirectoryFilter)
}

enum DirectoryOrder: CaseIterable { case hub, name, issues, cpu, memory }
enum SettingsPage: Hashable { case widgets, pins, thresholds, reminders }

/// All navigation state lives above the compact/regular branch and belongs to
/// this window. A compact stack includes the detail root. The split view uses
/// that same element as its detail column and pushes the remaining path.
@MainActor @Observable
final class WindowRouter {
    let investigation = Investigation()
    var area = WorkspaceArea.overview
    private(set) var overviewMode = CollectionTab.fleet
    var selection: CollectionTab {
        get { area == .attention ? .attention : overviewMode }
        set {
            if newValue != .attention { overviewMode = newValue }
            area = newValue == .attention ? .attention : .overview
        }
    }
    var collapsedGroups = Set<String>()
    var trendCards = false
    var compareGroup: String?
    var wantsOverview: Bool { selection == .fleet || trendCards || compareGroup != nil }

    func compare(_ group: String) {
        if selection != .devices { selection = .devices }
        compareGroup = compareGroup == group ? nil : group
        investigation.comparison = []
        investigation.fleetCursor = nil
        paths[.devices] = []
        revealMaster()
    }

    func returnToTrends(tab: CollectionTab, revision: Int) {
        guard layout.split, layoutRevision == revision, selection == tab, !showingSettings,
              tab == .fleet || (tab == .devices && compareGroup != nil) else { return }
        paths[tab] = []
        revealMaster()
    }

    func chooseStatus(_ state: WidgetStatus?) {
        status = state
        paths[.devices] = []
        scrollAnchors[.devices] = nil
        revealMaster()
    }

    var attentionGroup: String?
    var restoredArea: String { showingSettings ? "settings" : selection.rawValue }

    func restoreArea(_ raw: String) {
        if raw == "settings" { area = .settings }
        else { selection = CollectionTab(rawValue: raw) ?? .fleet }
    }
    var paths: [CollectionTab: [Destination]] = [:]
    private(set) var layout = WorkspaceLayout.compact
    private(set) var layoutRevision = 0
    var columns = NavigationSplitViewVisibility.all
    @ObservationIgnored var scrollAnchors: [CollectionTab: DeviceKey] = [:]
    private var preferredColumns: NavigationSplitViewVisibility?

    func resize(to next: WorkspaceLayout) {
        guard next != layout else { return }
        layoutRevision += 1
        layout = next
        if next.split {
            if preferredColumns == .detailOnly, currentDestination != nil {
                columns = .detailOnly
            } else {
                columns = next == .double ? .doubleColumn : preferredColumns ?? next.defaultColumns
                if columns == .detailOnly { columns = next.defaultColumns }
            }
        }
    }

    func setColumns(_ value: NavigationSplitViewVisibility, revision: Int) {
        guard revision == layoutRevision, layout.split, value != columns else { return }
        columns = value
        preferredColumns = value
    }

    func toggleSidebar() {
        setColumns(columns == .all ? .doubleColumn : .all, revision: layoutRevision)
    }

    func revealMaster() {
        if layout.split && columns == .detailOnly {
            setColumns(.doubleColumn, revision: layoutRevision)
        }
    }

    func navigate(to next: WorkspaceArea) {
        area = next
        revealMaster()
    }

    func selectDevice(_ key: DeviceKey?, in tab: CollectionTab, revision: Int) {
        guard let key, revision == layoutRevision, layout.split, !showingSettings,
              selection == tab, currentDestination?.deviceKey != key else { return }
        show(.device(key))
    }

    func updatePath(_ path: [Destination], tab: CollectionTab, revision: Int, root: Destination? = nil) {
        guard revision == layoutRevision, !showingSettings, selection == tab else { return }
        if layout.split {
            guard let root, paths[tab]?.first == root else { return }
            paths[tab] = [root] + path
        } else {
            paths[tab] = path
        }
    }

    var search = ""
    var searching = false
    var filter = DirectoryFilter.all
    var status: WidgetStatus?
    var resource: Resource?
    var order = DirectoryOrder.hub
    var showingSettings: Bool { area == .settings }
    var settingsPath = [SettingsPage]()
    var missingDevice = false
    var groupsExpanded = true

    var currentDestination: Destination? { showingSettings ? nil : paths[selection]?.last }

    var sidebarItem: SidebarItem? {
        get {
            if showingSettings { return nil }
            if selection == .devices, filter != .all { return .directory(filter) }
            return .tab(selection)
        }
        set {
            switch newValue {
            case .tab(let tab):
                if tab == .devices && filter != .all { setDirectory(.all) }
                selection = tab
            case .directory(let group): setDirectory(group)
            case nil: break
            }
        }
    }

    /// Reconcile membership even when the set of devices was unchanged (a group
    /// was renamed). A search or status filter is local to the window and survives.
    func retainGroups(_ groups: Set<String>) {
        if case .group(let group) = filter, !groups.contains(group) { filter = .all }
        if filter == .ungrouped, !groups.contains("") { filter = .all }
        if let group = attentionGroup, !groups.contains(group) { attentionGroup = nil }
        if let group = compareGroup, !groups.contains(group) {
            compareGroup = nil
            investigation.comparison = []
            investigation.fleetCursor = nil
        }
        collapsedGroups.formIntersection(groups)
    }

    func setDirectory(_ filter: DirectoryFilter) {
        selection = .devices
        if self.filter != filter { compareGroup = nil }
        self.filter = filter
        scrollAnchors[.devices] = nil
        revealMaster()
        paths[.devices] = []
    }

    func find() {
        revealMaster()
        selection = .devices
        paths[.devices] = []
        searching = true
    }

    func resetFilters() {
        search = ""
        status = nil
        resource = nil
        filter = .all
        compareGroup = nil
    }

    func openSettings(_ page: SettingsPage? = nil) {
        settingsPath = page.map { [$0] } ?? []
        navigate(to: .settings)
    }

    func show(_ destination: Destination) {
        paths[selection] = [destination]
    }

    func push(_ destination: Destination) {
        paths[selection, default: []].append(destination)
    }

    func open(_ route: WidgetRoute, preferences: Preferences, fleet: FleetHealth) {
        switch route {
        case .fleet, .attention:
            selection = route == .fleet ? .fleet : .attention
            paths[selection] = []
            revealMaster()
        case .settings:
            openSettings(.widgets)
        case .device(let reference, let panel):
            guard let key = preferences.resolve(reference), fleet[key] != nil else {
                missingDevice = true
                return
            }
            if currentDestination?.deviceKey != key {
                selection = .devices
                resetFilters()
            }
            switch panel {
            case .summary: show(.device(key))
            case .traffic: show(.traffic(key))
            case .cpu, .memory, .disk, .gpu:
                if let resource = Resource(rawValue: panel.rawValue) { show(.history(key, resource)) }
            }
        }
    }
}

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
    case all, pinned, group(String)

    var label: String {
        switch self {
        case .all: CollectionTab.devices.label
        case .pinned: String(localized: "Pinned")
        case .group(let name): name
        }
    }
}

enum SidebarItem: Hashable {
    case tab(CollectionTab)
    case directory(DirectoryFilter)
}

enum DirectoryOrder: CaseIterable { case hub, name, issues }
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
    var attentionGroup: String?
    var restoredArea: String { showingSettings ? "settings" : selection.rawValue }

    func restoreArea(_ raw: String) {
        if raw == "settings" { area = .settings }
        else { selection = CollectionTab(rawValue: raw) ?? .fleet }
    }
    var paths: [CollectionTab: [Destination]] = [:]
    var columns = NavigationSplitViewVisibility.all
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

    func setDirectory(_ filter: DirectoryFilter) {
        selection = .devices
        self.filter = filter
        paths[.devices] = []
    }

    func find() {
        selection = .devices
        paths[.devices] = []
        searching = true
    }

    func resetFilters() {
        search = ""
        status = nil
        resource = nil
        filter = .all
    }

    func openSettings(_ page: SettingsPage? = nil) {
        settingsPath = page.map { [$0] } ?? []
        area = .settings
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
            if columns == .detailOnly { columns = .doubleColumn }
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

import SwiftUI

private struct VisibleStackKey: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    var visibleStack: Bool {
        get { self[VisibleStackKey.self] }
        set { self[VisibleStackKey.self] = newValue }
    }
}

struct Workspace: View {
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router

    var body: some View {
        let state = router.investigation
        let window = state.overviewWindow
        let budget = 120
        let query = ReadKey.overview(window, budget)
        let active = phase == .active && router.area == .overview && router.currentDestination == nil
            && router.wantsOverview && monitor.confirmed
            && !monitor.fleet.devices.isEmpty && (monitor.fleet.devices.count <= 30 || state.requestedLargeOverview)
        shell.background {
            // The keyboard may cover the list, but must not replace the search field's stack.
            GeometryReader { proxy in
                let layout = WorkspaceLayout(width: proxy.size.width, height: proxy.size.height,
                                             regular: sizeClass == .regular, accessibility: type.isAccessibilitySize)
                Color.clear.onChange(of: layout, initial: true) { _, value in router.resize(to: value) }
            }
            .ignoresSafeArea(.keyboard)
        }
        .onChange(of: monitor.confirmed ? Set(monitor.fleet.devices.map { $0.group ?? "" }) : nil,
                  initial: true) { _, groups in
            if let groups { router.retainGroups(groups) }
        }
        .onChange(of: monitor.confirmed ? monitor.fleet.devices.map(\.key) : nil, initial: true) { _, keys in
            guard let keys else { return }
            router.investigation.retainDevices(Set(keys))
            if let key = router.currentDestination?.deviceKey, !keys.contains(key) {
                router.revealMaster()
            }
        }
        .task(id: QueryTask(key: query, active: active, retry: state.overviewRetry)) {
            guard active else { return }
            await state.overview.load(query, monitor: monitor, repeatEvery: window.pollSeconds, retry: state.overviewRetry) { hub, scope in
                try await hub.overview(scope: scope, window: window.rawValue, pointBudget: budget)
            }
        }
    }

    @ViewBuilder private var shell: some View {
        @Bindable var router = router
        if router.layout.split {
            let revision = router.layoutRevision
            NavigationSplitView(columnVisibility: Binding(
                get: { router.columns },
                set: { router.setColumns($0, revision: revision) }
            )) {
                sidebar
                    .navigationSplitViewColumnWidth(min: 210, ideal: 225, max: 250)
            } content: {
                Group {
                    if router.showingSettings {
                        SettingsIndex()
                    } else {
                        CollectionView(tab: router.selection, split: true)
                    }
                }
                .navigationSplitViewColumnWidth(min: 280, ideal: router.layout == .double ? 290 : 320, max: 360)
                .toolbar {
                    if router.columns != .all {
                        ToolbarItem(placement: .topBarLeading) {
                            Button { router.toggleSidebar() } label: {
                                Label("Toggle Sidebar", systemImage: "sidebar.left")
                            }.accessibilityIdentifier("sidebar.toggle")
                        }
                    }
                }
            } detail: {
                if router.showingSettings {
                    SettingsView()
                } else { splitDetail }
            }
            .navigationSplitViewStyle(.balanced)
        } else {
            TabView(selection: $router.area) {
                compact(router.overviewMode)
                    .tabItem { Label("Overview", systemImage: "rectangle.3.group") }
                    .tag(WorkspaceArea.overview)
                compact(.attention)
                    .tabItem { Label("Attention", systemImage: "exclamationmark.triangle") }
                    .badge(monitor.badge)
                    .tag(WorkspaceArea.attention)
                SettingsView()
                    .tabItem { Label("Settings", systemImage: "gearshape") }
                    .tag(WorkspaceArea.settings)
            }
        }
    }

    private var sidebar: some View {
        @Bindable var router = router
        let revision = router.layoutRevision
        let sidebarSelection = Binding<SidebarItem?>(
            get: { router.sidebarItem },
            set: { value in
                guard revision == router.layoutRevision, value != router.sidebarItem else { return }
                router.sidebarItem = value
            }
        )
        let groups = Dictionary(grouping: monitor.fleet.devices) { $0.group ?? "" }
        return List(selection: sidebarSelection) {
            Section {
                ForEach(CollectionTab.allCases, id: \.self) { tab in
                    Label(tab.label, systemImage: tab.symbol)
                        .badge(tab == .attention ? monitor.badge : 0)
                        .tag(SidebarItem.tab(tab))
                }
                Label("Pinned", systemImage: "pin")
                    .tag(SidebarItem.directory(.pinned))
            }
            if !groups.isEmpty {
                Section("Groups", isExpanded: $router.groupsExpanded) {
                    ForEach(groups.keys.sorted(), id: \.self) { group in
                        let filter: DirectoryFilter = group.isEmpty ? .ungrouped : .group(group)
                        VStack(alignment: .leading, spacing: 4) {
                            Label(filter.label, systemImage: group.isEmpty ? "tray" : "folder")
                            GroupTally(devices: groups[group] ?? [], affected: monitor.attention.affected)
                        }
                        .tag(SidebarItem.directory(filter))
                        .hoverEffect(.highlight)
                    }
                }
            }
            Button { router.openSettings() } label: {
                Label("Settings", systemImage: "gearshape")
            }
        }
        .listStyle(.sidebar)
        .navigationTitle("Guanlan")
    }

    private func compact(_ tab: CollectionTab) -> some View {
        let revision = router.layoutRevision
        let path = Binding(
            get: { router.paths[tab] ?? [] },
            set: { router.updatePath($0, tab: tab, revision: revision) }
        )
        return NavigationStack(path: path) {
            CollectionView(tab: tab, split: false)
                .navigationDestination(for: Destination.self) { destination in
                    DestinationView(destination: destination)
                }
        }
        .environment(\.visibleStack, !router.showingSettings && router.selection == tab)
        .id(tab)
    }

    private var splitDetail: some View {
        let tab = router.selection
        let revision = router.layoutRevision
        let root = router.paths[tab]?.first
        let path = Binding(
            get: { Array((router.paths[tab] ?? []).dropFirst()) },
            set: { router.updatePath($0, tab: tab, revision: revision, root: root) }
        )
        return NavigationStack(path: path) {
            Group {
                if let root {
                    DestinationView(destination: root)
                } else if tab == .fleet, !monitor.fleet.devices.isEmpty {
                    List {
                        FleetDashboard()
                        FleetTrendView()
                    }
                    .readablePanel(DesignMetrics.wideMaxWidth)
                    .navigationTitle("Trends")
                } else if tab == .devices, let group = router.compareGroup {
                    let groups = router.groups(in: monitor.fleet, preferences: monitor.preferences,
                                               affected: monitor.attention.affected)
                    if let selection = groups.first(where: { $0.id == group }) {
                        List { FleetTrendView(deviceKeys: selection.devices.map(\.key)) }
                            .readablePanel(DesignMetrics.wideMaxWidth)
                            .navigationTitle(group.isEmpty ? String(localized: "Ungrouped") : group)
                    } else {
                        ContentUnavailableView("No matching devices", systemImage: "magnifyingglass")
                    }
                } else {
                    ContentUnavailableView("Select a device", systemImage: "desktopcomputer",
                                           description: Text("Choose a device or a reading to inspect it here."))
                }
            }
            .navigationDestination(for: Destination.self) { destination in
                DestinationView(destination: destination)
            }
        }
        .id(root)
    }
}

private struct DestinationView: View {
    let destination: Destination
    @Environment(Monitor.self) private var monitor

    var body: some View {
        if monitor.fleet[destination.deviceKey] == nil {
            ContentUnavailableView("Device unavailable", systemImage: "questionmark.folder",
                                   description: Text("Refresh the list or choose another device."))
        } else {
            switch destination {
            case .device(let key): DeviceView(key: key)
            case .history(let key, let resource): HistoryView(key: key, resource: resource)
            case .traffic(let key): TrafficView(key: key)
            case .live(let key): LiveView(key: key)
            }
        }
    }
}

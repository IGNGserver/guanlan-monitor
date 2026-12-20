import SwiftUI

struct Workspace: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router

    var body: some View {
        @Bindable var router = router
        if sizeClass == .regular {
            NavigationSplitView(columnVisibility: $router.columns) {
                sidebar
                    .navigationSplitViewColumnWidth(min: 185, ideal: 225, max: 320)
            } content: {
                CollectionView(tab: router.selection, split: true)
                    .navigationSplitViewColumnWidth(min: 260, ideal: 330, max: 500)
            } detail: {
                splitDetail
            }
            .navigationSplitViewStyle(.balanced)
        } else {
            // Keep the three real destinations mounted regardless of status.
            // A pin or group becomes a filter in Devices when the window narrows.
            TabView(selection: $router.selection) {
                compact(.fleet)
                compact(.devices)
                compact(.attention).badge(monitor.badge)
            }
        }
    }

    private var sidebar: some View {
        @Bindable var router = router
        let groups = monitor.fleet.devices.compactMap(\.group).filter { !$0.isEmpty }
        return List(selection: $router.sidebarItem) {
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
                    ForEach(Set(groups).sorted(), id: \.self) { group in
                        Label(group, systemImage: "folder")
                            .tag(SidebarItem.directory(.group(group)))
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
        let path = Binding(
            get: { router.paths[tab] ?? [] },
            set: { if sizeClass != .regular { router.paths[tab] = $0 } }
        )
        return NavigationStack(path: path) {
            CollectionView(tab: tab, split: false)
                .navigationDestination(for: Destination.self) { destination in
                    DestinationView(destination: destination)
                }
        }
        .tabItem { Label(tab.label, systemImage: tab.symbol) }
        .tag(tab)
    }

    private var splitDetail: some View {
        let tab = router.selection
        let root = router.paths[tab]?.first
        let path = Binding(
            get: { Array((router.paths[tab] ?? []).dropFirst()) },
            set: { newPath in
                guard let root, sizeClass == .regular, router.paths[tab]?.first == root else { return }
                router.paths[tab] = [root] + newPath
            }
        )
        return NavigationStack(path: path) {
            Group {
                if let root {
                    DestinationView(destination: root)
                } else if tab == .fleet, !monitor.fleet.devices.isEmpty {
                    List { FleetTrendView() }
                        .navigationTitle("Trends")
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

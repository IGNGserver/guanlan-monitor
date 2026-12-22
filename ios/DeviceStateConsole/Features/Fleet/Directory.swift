import SwiftUI

struct DirectoryMenu: View {
    @Environment(WindowRouter.self) private var router
    @Environment(Monitor.self) private var monitor

    @State private var presenting = false

    var body: some View {
        if router.layout.split {
            Button { presenting = true } label: { icon }
                .accessibilityIdentifier("directory.filters")
                .popover(isPresented: $presenting) {
                    Form { controls }
                        .frame(idealWidth: 360, idealHeight: 420)
                        .presentationCompactAdaptation(.sheet)
                }
        } else {
            Menu { controls } label: { icon }
        }
    }

    private var icon: some View {
        let filtered = router.status != nil || router.resource != nil || router.filter != .all
        return Label("Filter and Sort", systemImage: filtered ? "line.3.horizontal.decrease.circle.fill" :
                     "line.3.horizontal.decrease.circle")
    }

    @ViewBuilder private var controls: some View {
        @Bindable var router = router
        Picker("Show", selection: Binding(get: { router.filter }, set: { router.setDirectory($0) })) {
            Text("All Devices").tag(DirectoryFilter.all)
            Text("Pinned").tag(DirectoryFilter.pinned)
            ForEach(Set(monitor.fleet.devices.compactMap(\.group)).sorted(), id: \.self) { name in
                Text(name).tag(DirectoryFilter.group(name))
            }
        }
        Picker("Density", selection: $router.trendCards) {
            Text("Compact").tag(false)
            Text("Trend cards").tag(true)
        }
        Picker("Status", selection: $router.status) {
            Text("Any Status").tag(nil as WidgetStatus?)
            ForEach(WidgetStatus.allCases, id: \.self) { state in
                Text(state.label).tag(Optional(state))
            }
        }
        Picker("Resource", selection: $router.resource) {
            Text("Any Reading").tag(nil as Resource?)
            ForEach(Resource.monitored, id: \.self) { resource in
                Label(resource.title, systemImage: resource.symbol).tag(Optional(resource))
            }
        }
        Picker("Sort By", selection: $router.order) {
            Text("Hub Order").tag(DirectoryOrder.hub)
            Text("Name").tag(DirectoryOrder.name)
            Text("Attention").tag(DirectoryOrder.issues)
        }
        Button("Clear Filters") { router.resetFilters() }
    }
}

struct DirectorySections: View {
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router

    private struct DirectoryGroup: Identifiable {
        let id: String
        var devices: [DeviceSummary]
    }

    private var groups: [DirectoryGroup] {
        let fleet = monitor.fleet
        let query = router.search.trimmingCharacters(in: .whitespacesAndNewlines)
        var matches = fleet.devices.filter { device in
            if let status = router.status, status != device.state { return false }
            if let resource = router.resource, device.percentage(resource) == nil { return false }
            if !query.isEmpty, ![device.displayName, device.deviceId, device.group ?? ""].contains(where: {
                $0.localizedStandardContains(query)
            }) { return false }
            switch router.filter {
            case .all: return true
            case .pinned: return monitor.preferences.isPinned(device.key)
            case .group(let name): return device.group == name
            }
        }
        switch router.order {
        case .hub: break
        case .name:
            matches.sort { $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending }
        case .issues:
            let ranking = Dictionary(uniqueKeysWithValues: fleet.concerns.enumerated().map { ($0.element.id, $0.offset) })
            matches.sort { (ranking[$0.key] ?? .max) < (ranking[$1.key] ?? .max) }
        }
        var result = [DirectoryGroup]()
        var indices = [String: Int]()
        for device in matches {
            let name = device.group ?? ""
            if let index = indices[name] {
                result[index].devices.append(device)
            } else {
                indices[name] = result.count
                result.append(DirectoryGroup(id: name, devices: [device]))
            }
        }
        if let index = indices[""] {
            let ungrouped = result.remove(at: index)
            result.append(ungrouped)
        }
        return result
    }

    var body: some View {
        let filtered = groups
        if filtered.isEmpty {
            ContentUnavailableView {
                Label("No matching devices", systemImage: "magnifyingglass")
            } actions: {
                Button("Clear Filters") { router.resetFilters() }
            }
        } else {
            ForEach(filtered) { group in
                Section {
                    DisclosureGroup(isExpanded: Binding(
                        get: { !router.collapsedGroups.contains(group.id) || !router.search.isEmpty },
                        set: { expanded in
                            if expanded { router.collapsedGroups.remove(group.id) }
                            else { router.collapsedGroups.insert(group.id) }
                        }
                    )) {
                        ForEach(group.devices, id: \.key) { device in
                            DeviceButton(device: device)
                        }
                    } label: {
                        Text(group.id.isEmpty ? String(localized: "Ungrouped") : group.id)
                        Spacer()
                        Text(group.devices.count.formatted()).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }
}

struct DeviceButton: View {
    let device: DeviceSummary
    var showReading = true
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router

    private var pinned: Bool { monitor.preferences.isPinned(device.key) }

    var body: some View {
        Button {
            router.show(.device(device.key))
        } label: {
            DeviceCard(device: device, showReading: showReading, pinned: pinned)
        }
        .accessibilityIdentifier("device.\(device.deviceId)")
        .tag(device.key)
        .id(device.key)
        .background {
            GeometryReader { proxy in
                Color.clear.preference(key: DeviceOffsets.self,
                    value: [device.key: proxy.frame(in: .named("directory-scroll")).minY])
            }
        }
        .contextMenu { pinButton }
        .swipeActions(edge: .leading) { pinButton }
        .accessibilityAction(named: Text(pinAction)) { togglePin() }
    }

    private var pinAction: String { pinned ? String(localized: "Unpin") : String(localized: "Pin") }
    private var pinButton: some View {
        Button(action: togglePin) { Label(pinAction, systemImage: pinned ? "pin.slash" : "pin") }
    }

    private func togglePin() { monitor.edit { $0.togglePin(device.key) } }
}

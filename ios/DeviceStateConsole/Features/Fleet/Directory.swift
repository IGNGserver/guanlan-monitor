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
                .accessibilityIdentifier("directory.filters")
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
            Text("Attention").tag(DirectoryFilter.attention)
            Text("Ungrouped").tag(DirectoryFilter.ungrouped)
            ForEach(Set(monitor.fleet.devices.compactMap(\.group).filter { !$0.isEmpty }).sorted(), id: \.self) { name in
                Text(name).tag(DirectoryFilter.group(name))
            }
        }
        Picker("Density", selection: $router.trendCards) {
            Text("Compact").tag(false)
            Text("Trend cards").tag(true)
        }
        Picker("Status", selection: Binding(get: { router.status }, set: { router.chooseStatus($0) })) {
            Text("Any Status").tag(nil as WidgetStatus?)
            ForEach(WidgetStatus.allCases, id: \.self) { state in
                Text(state.label).tag(Optional(state))
            }
        }
        .accessibilityIdentifier("directory.status")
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
            Text("CPU").tag(DirectoryOrder.cpu)
            Text("Memory").tag(DirectoryOrder.memory)
        }
        Button("Clear Filters") { router.resetFilters() }
    }
}

struct DirectorySections: View {
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router

    private var groups: [WindowRouter.DirectoryGroup] {
        router.groups(in: monitor.fleet, preferences: monitor.preferences, affected: monitor.attention.affected)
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
                        Button {
                            router.compare(group.id)
                        } label: {
                            Label(router.compareGroup == group.id ? "Hide comparison" : "Compare devices",
                                  systemImage: "chart.xyaxis.line")
                        }
                        .accessibilityIdentifier("directory.compare")
                        if !router.layout.split, router.compareGroup == group.id {
                            FleetTrendView(deviceKeys: group.devices.map(\.key))
                        }
                        ForEach(group.devices, id: \.key) { device in
                            DeviceButton(device: device)
                        }
                    } label: {
                        let name = Text(group.id.isEmpty ? String(localized: "Ungrouped") : group.id)
                        let tally = GroupTally(devices: group.devices, affected: monitor.attention.affected)
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 8) { name; Spacer(minLength: 0); tally }
                                .fixedSize(horizontal: true, vertical: false)
                            VStack(alignment: .leading, spacing: 4) { name; tally }
                        }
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
            if showReading { DeviceCard(device: device, pinned: pinned) }
            else {
                FleetDeviceLabel(device: device, pinned: pinned,
                                 checked: device.state == .online ? monitor.detailReadings[device.key]?.date : nil)
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("device.\(device.deviceId)")
        .tag(device.key)
        .id(device.key)
        .background {
            GeometryReader { proxy in
                Color.clear.preference(key: DeviceOffsets.self,
                    value: [device.key: proxy.frame(in: .named("directory-scroll")).minY])
            }
        }
        .hoverEffect(.highlight)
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

extension WindowRouter {
    struct DirectoryGroup: Identifiable {
        let id: String
        var devices: [DeviceSummary]
    }

    func groups(in fleet: FleetHealth, preferences: Preferences, affected: Set<DeviceKey>) -> [DirectoryGroup] {
        let query = self.search.trimmingCharacters(in: .whitespacesAndNewlines)
        var matches = fleet.devices.filter { device in
            if let status = self.status, status != device.state { return false }
            if let resource = self.resource, device.percentage(resource) == nil { return false }
            if !query.isEmpty, ![device.displayName, device.deviceId, device.group ?? "", device.os, device.platform ?? "", device.arch ?? ""].contains(where: {
                $0.localizedStandardContains(query)
            }) { return false }
            switch self.filter {
            case .all: return true
            case .ungrouped: return (device.group ?? "").isEmpty
            case .attention: return affected.contains(device.key)
            case .pinned: return preferences.isPinned(device.key)
            case .group(let name): return device.group == name
            }
        }
        switch self.order {
        case .hub: break
        case .name:
            matches.sort { $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending }
        case .cpu, .memory:
            let metric: Resource = self.order == .cpu ? .cpu : .memory
            matches.sort { ($0.percentage(metric) ?? -1) > ($1.percentage(metric) ?? -1) }
        case .issues:
            let ranking = Dictionary(fleet.concerns.enumerated().map { ($0.element.id, $0.offset) },
                                     uniquingKeysWith: { first, _ in first })
            matches.sort { a, b in
                let alerted = affected.contains(a.key)
                if alerted != affected.contains(b.key) { return alerted }
                return (ranking[a.key] ?? .max) < (ranking[b.key] ?? .max)
            }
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

}

struct GroupTally: View {
    let devices: [DeviceSummary]
    let affected: Set<DeviceKey>

    var body: some View {
        let online = devices.lazy.filter { $0.state == .online }.count
        let offline = devices.lazy.filter { $0.state == .offline }.count
        let issues = devices.lazy.filter { affected.contains($0.key) }.count
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { counts(online: online, offline: offline, issues: issues) }
            VStack(alignment: .leading, spacing: 4) { counts(online: online, offline: offline, issues: issues) }
        }
        // The sidebar can supply an icon-only label style. Counts must stay visible.
        .labelStyle(.titleAndIcon)
        .font(.caption.monospacedDigit())
        .accessibilityElement(children: .combine)
    }

    private func counts(online: Int, offline: Int, issues: Int) -> some View {
        Group {
            Label("\(online)/\(devices.count)", systemImage: "checkmark.circle")
                .foregroundStyle(BrandColors.online)
                .accessibilityLabel("\(online) online of \(devices.count)")
            if offline != 0 {
                Label(offline.formatted(), systemImage: WidgetStatus.offline.symbol)
                    .foregroundStyle(BrandColors.offline)
                    .accessibilityLabel("\(offline) offline")
            }
            if issues != 0 {
                Label(issues.formatted(), systemImage: "exclamationmark.triangle")
                    .foregroundStyle(BrandColors.warning)
                    .accessibilityLabel("\(issues) need attention")
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }
}

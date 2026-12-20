import SwiftUI

struct DirectoryMenu: View {
    @Environment(WindowRouter.self) private var router
    @Environment(Monitor.self) private var monitor

    var body: some View {
        @Bindable var router = router
        Menu {
            Picker("Show", selection: Binding(get: { router.filter }, set: { router.setDirectory($0) })) {
                Text("All Devices").tag(DirectoryFilter.all)
                Text("Pinned").tag(DirectoryFilter.pinned)
                ForEach(Set(monitor.fleet.devices.compactMap(\.group)).sorted(), id: \.self) { name in
                    Text(name).tag(DirectoryFilter.group(name))
                }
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
        } label: {
            let filtered = router.status != nil || router.resource != nil || router.filter != .all
            Label("Filter and Sort", systemImage: filtered ? "line.3.horizontal.decrease.circle.fill" :
                    "line.3.horizontal.decrease.circle")
        }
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
                Section(group.id.isEmpty ? String(localized: "Ungrouped") : group.id) {
                    ForEach(group.devices, id: \.key) { device in
                        DeviceButton(device: device)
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
    private var issue: HealthIssue? { monitor.fleet.concern(device.key)?.leading }

    var body: some View {
        Button {
            router.show(.device(device.key))
        } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .firstTextBaseline) {
                    Text(monitor.fleet.name(of: device))
                        .font(.headline)
                    if pinned { Image(systemName: "pin.fill").accessibilityLabel("Pinned") }
                }
                ViewThatFits(in: .horizontal) {
                    HStack { statusAndTime }
                    VStack(alignment: .leading, spacing: 3) { statusAndTime }
                }
                if showReading && device.state == .online {
                    if let issue {
                        Label(issue.label, systemImage: issue.symbol)
                            .font(.callout)
                    } else if let metric = router.resource ?? Resource.monitored.first(where: {
                        device.percentage($0) != nil
                    }), let reading = device.percentage(metric) {
                        Text("\(metric.title) \((reading / 100).formatted(.percent.precision(.fractionLength(0...2))))")
                            .font(.callout)
                            .monospacedDigit()
                    } else {
                        Text("No usable readings").font(.caption)
                    }
                }
            }
            .foregroundStyle(.primary)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .accessibilityElement(children: .combine)
        }
        .accessibilityIdentifier("device.\(device.deviceId)")
        .tag(device.key)
        .id(device.key)
        .contextMenu { pinButton }
        .swipeActions(edge: .leading) { pinButton }
        .accessibilityAction(named: Text(pinAction)) { togglePin() }
    }

    @ViewBuilder private var statusAndTime: some View {
        Label(device.state.label, systemImage: device.state.symbol).font(.subheadline)
        ReportAge(device: device)
    }

    private var pinAction: String { pinned ? String(localized: "Unpin") : String(localized: "Pin") }
    private var pinButton: some View {
        Button(action: togglePin) { Label(pinAction, systemImage: pinned ? "pin.slash" : "pin") }
    }

    private func togglePin() { monitor.edit { $0.togglePin(device.key) } }
}

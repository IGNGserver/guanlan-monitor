import SwiftUI

struct DeviceOffsets: PreferenceKey {
    static let defaultValue: [DeviceKey: CGFloat] = [:]
    static func reduce(value: inout [DeviceKey: CGFloat], nextValue: () -> [DeviceKey: CGFloat]) {
        value.merge(nextValue(), uniquingKeysWith: min)
    }
}

struct CollectionView: View {
    let tab: CollectionTab
    let split: Bool
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router

    var body: some View {
        @Bindable var router = router
        Group {
            if tab == .devices {
                list.searchable(text: $router.search, isPresented: $router.searching,
                                prompt: "Device, group or identifier")
            } else {
                list
            }
        }
        .navigationTitle(tab == .attention ? tab.label : String(localized: "Overview"))
        .toolbar {
            if tab == .devices { ToolbarItem { DirectoryMenu() } }
            ToolbarItem {
                Button {
                    Task { await monitor.refresh() }
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .disabled(monitor.refreshing || monitor.accessDenied)
            }
        }
    }

    private var list: some View {
        let revision = router.layoutRevision
        let selected = Binding<DeviceKey?>(
            get: { split ? router.currentDestination?.deviceKey : nil },
            set: { value in
                guard split, let value, monitor.fleet[value] != nil else { return }
                router.selectDevice(value, in: tab, revision: revision)
            }
        )
        return ScrollViewReader { proxy in
            List(selection: selected) {
                if tab != .attention { OverviewControls(tab: tab) }
                CheckSection()
                if monitor.checkedAt == nil {
                    if monitor.problem == nil { ProgressView("Loading devices") }
                } else if monitor.fleet.devices.isEmpty {
                    ContentUnavailableView("No devices", systemImage: "desktopcomputer",
                                           description: Text("Devices appear here after an agent reports to the Hub."))
                    Button("Refresh") { Task { await monitor.refresh() } }
                } else {
                    switch tab {
                    case .fleet: FleetSections(split: split)
                    case .devices: DirectorySections()
                    case .attention: AttentionSections()
                    }
                }
            }
            .coordinateSpace(name: "directory-scroll")
            .onPreferenceChange(DeviceOffsets.self) { offsets in
                guard revision == router.layoutRevision, tab == router.selection, !router.showingSettings else { return }
                let top = offsets.filter { $0.value >= -20 }.min { $0.value < $1.value }
                // Do not jump past the summary if the first device is still far below the title.
                if let top { router.scrollAnchors[tab] = top.value < 140 ? top.key : nil }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(20)
            .refreshable { await monitor.refresh() }
            .onAppear {
                guard router.selection == tab else { return }
                if let top = router.scrollAnchors[tab], monitor.fleet[top] != nil {
                    proxy.scrollTo(top, anchor: .top)
                } else if let key = router.currentDestination?.deviceKey {
                    proxy.scrollTo(key, anchor: .center)
                }
            }
            .onChange(of: router.currentDestination?.deviceKey) { _, key in
                if split, let key { proxy.scrollTo(key, anchor: .center) }
            }
        }
    }
}

private struct OverviewControls: View {
    let tab: CollectionTab
    @Environment(WindowRouter.self) private var router
    @Environment(Monitor.self) private var monitor
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        @Bindable var router = router
        @Bindable var state = router.investigation
        Section {
            Picker("Overview", selection: Binding(
                get: { router.overviewMode }, set: { router.selection = $0 }
            )) {
                Text("Summary").tag(CollectionTab.fleet)
                Text("Devices").tag(CollectionTab.devices)
            }
            .designChoicePicker(accessibilitySize: type.isAccessibilitySize)
            .accessibilityIdentifier("overview.mode")
            if tab == .devices && (router.filter != .all || router.status != nil || router.resource != nil) {
                Button("Clear Filters") { router.resetFilters() }
            }
            if !monitor.fleet.devices.isEmpty && (tab == .fleet || router.trendCards) {
                Picker("Overview range", selection: $state.overviewWindow) {
                    ForEach([HistoryWindow.fiveMinutes, .hour, .day], id: \.self) { window in
                        Text(window.rawValue).tag(window)
                    }
                }
                .designChoicePicker(accessibilitySize: type.isAccessibilitySize)
                .accessibilityIdentifier("overview.range")
                if tab == .devices, monitor.fleet.devices.count > 30 && !state.requestedLargeOverview {
                    Button(tr("Load comparison")) { state.requestedLargeOverview = true }
                }
                if monitor.confirmed && (monitor.fleet.devices.count <= 30 || state.requestedLargeOverview) {
                    ReadStatus(failure: state.overview.failure,
                               waiting: state.overview.value?.window != state.overviewWindow.rawValue) {
                        state.overviewRetry += 1
                    }
                }
            }
        }
    }
}

private struct CheckSection: View {
    @Environment(Monitor.self) private var monitor

    var body: some View {
        Section {
            if let error = monitor.problem {
                Label(error.message, systemImage: "exclamationmark.triangle")
                    .font(.callout)
                if !monitor.accessDenied {
                    Button("Try Again") { Task { await monitor.refresh() } }
                        .disabled(monitor.refreshing)
                }
            }
            if let checkedAt = monitor.checkedAt {
                Label {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(monitor.confirmed ? String(localized: "Hub checked") : String(localized: "Last confirmed"))
                        Text(checkedAt, format: .dateTime.month().day().hour().minute().second())
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                    }
                } icon: {
                    Image(systemName: monitor.confirmed ? "checkmark.circle" : "clock")
                }
                .font(.subheadline)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

private struct FleetSections: View {
    let split: Bool
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    private var fleet: FleetHealth { monitor.fleet }

    var body: some View {
        Section {
            Button {
                router.selection = .attention
                router.paths[.attention] = []
            } label: {
                VStack(alignment: .leading, spacing: 8) {
                    Text("\(fleet.devices.count) devices").font(.headline)
                    Text("\(fleet.concerns.count) need attention")
                        .font(.title2.bold())
                        .monospacedDigit()
                    Text("\(fleet.online) online · \(fleet.offline) offline")
                        .font(.body)
                        .foregroundStyle(.primary)
                    if fleet.unknown > 0 {
                        Text("\(fleet.unknown) unknown")
                            .foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .accessibilityIdentifier("fleet.attention")
            ForEach(fleet.concerns.prefix(3)) { concern in
                let issue = IssueButton(device: concern.device, issue: concern.leading, showName: true)
                if monitor.preferences.isPinned(concern.id) {
                    // The pinned row already owns this device’s scroll anchor.
                    issue
                } else {
                    issue.tag(concern.id).id(concern.id)
                }
            }
        }
        if !monitor.preferences.pins.isEmpty {
            Section("Pinned") {
                ForEach(monitor.preferences.pins) { pin in
                    if let device = fleet[pin.key] {
                        DeviceButton(device: device)
                    }
                }
            }
        }
        if !split { FleetTrendView() }
    }
}

private struct AttentionSections: View {
    @Environment(Monitor.self) private var monitor
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @State private var order = [DeviceKey]()
    @Environment(WindowRouter.self) private var router
    private var groups: [String] {
        Set(monitor.fleet.devices.compactMap(\.group)).sorted()
    }
    private var queue: [Concern] {
        guard let group = router.attentionGroup, groups.contains(group) else { return monitor.fleet.concerns }
        return monitor.fleet.concerns.filter { $0.device.group == group }
    }
    private var currentOrder: [DeviceKey] { queue.map(\.id) }
    private var ordered: [Concern] {
        if !voiceOver || order.isEmpty { return queue }
        let known = Set(order)
        let visible = Set(currentOrder)
        return order.filter { visible.contains($0) }.compactMap { monitor.fleet.concern($0) }
            + queue.filter { !known.contains($0.id) }
    }

    var body: some View {
        @Bindable var router = router
        if !groups.isEmpty {
            Picker("Groups", selection: $router.attentionGroup) {
                Text("All groups").tag(nil as String?)
                ForEach(groups, id: \.self) { Text($0).tag(Optional($0)) }
            }
            .onChange(of: groups, initial: true) { _, names in
                if let selected = router.attentionGroup, !names.contains(selected) { router.attentionGroup = nil }
            }
        }
        if queue.isEmpty {
            if !monitor.confirmed {
                ContentUnavailableView("Check needed", systemImage: "clock")
            } else if !monitor.fleet.hasReadings || monitor.fleet.unknown > 0 {
                ContentUnavailableView("Incomplete readings", systemImage: "questionmark.circle",
                                       description: Text("Some devices have no usable readings."))
            } else {
                ContentUnavailableView("No issues reported", systemImage: "checkmark.circle")
            }
        } else {
            Section {
                if voiceOver, !order.isEmpty, order != currentOrder {
                    Button("Ranking changed. Update order") { order = currentOrder }
                }
            }
            .onAppear { order = currentOrder }
            ForEach([WidgetSeverity.critical, .warning, nil], id: \.self) { severity in
                let entries = ordered.filter {
                    ($0.leading.resource == nil ? nil : $0.leading.severity) == severity
                }
                if !entries.isEmpty {
                    Section(severity?.label ?? String(localized: "Offline devices")) {
                        ForEach(entries) { concern in
                            DeviceButton(device: concern.device, showReading: false)
                            ForEach(concern.issues) { issue in
                                IssueButton(device: concern.device, issue: issue, showName: false)
                            }
                        }
                    }
                }
            }
        }
    }
}

private struct IssueButton: View {
    let device: DeviceSummary
    let issue: HealthIssue
    let showName: Bool
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router

    var body: some View {
        Button {
            let key = device.key
            router.show(issue.resource.map { .history(key, $0) } ?? .device(key))
        } label: {
            Label {
                VStack(alignment: .leading, spacing: 4) {
                    if showName { Text(monitor.fleet.name(of: device)).font(.headline) }
                    Text(issue.label)
                    if showName || !device.hasRecentReport(at: .now) { ReportAge(device: device) }
                }
                .foregroundStyle(.primary)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            } icon: {
                Image(systemName: issue.symbol)
                    .foregroundStyle(issue.resource == nil ? BrandColors.offline :
                                     (issue.severity == .critical ? BrandColors.critical : BrandColors.warning))
            }
        }
        .accessibilityIdentifier("issue.\(device.deviceId).\(issue.id)")
    }
}

struct ReportAge: View {
    let device: DeviceSummary

    var body: some View {
        Group {
            if let time = device.lastSeenAt {
                if device.state != .online {
                    Text("Hub record updated \(time, format: .dateTime.month().day().hour().minute())")
                } else if !device.hasRecentReport(at: .now) {
                    Text("Last reading \(time, format: .dateTime.month().day().hour().minute())")
                } else {
                    Text(time, style: .relative)
                }
            } else {
                Text("No report time")
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
    }
}

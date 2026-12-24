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
        .navigationTitle(tab == .attention || (split && tab == .devices) ? tab.label : String(localized: "Overview"))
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
            List(selection: split && tab == .devices ? selected : nil) {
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
            if tab == .devices {
                Picker("Status", selection: Binding(get: { router.status }, set: { router.chooseStatus($0) })) {
                    Text("All").tag(nil as WidgetStatus?)
                    ForEach(WidgetStatus.allCases, id: \.self) { status in
                        Text(status.label).tag(Optional(status))
                    }
                }
                .designChoicePicker(accessibilitySize: type.isAccessibilitySize || router.layout.split)
                .accessibilityIdentifier("directory.status")
            }
            if tab == .devices && (router.filter != .all || router.status != nil || router.resource != nil) {
                Button("Clear Filters") { router.resetFilters() }
            }
            if !monitor.fleet.devices.isEmpty && router.wantsOverview {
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
                VStack(alignment: .leading, spacing: 12) {
                    HStack {
                        Label("Attention", systemImage: "exclamationmark.triangle")
                            .font(.headline)
                        Spacer()
                        Image(systemName: "chevron.forward").font(.footnote.weight(.semibold))
                            .foregroundStyle(.secondary).accessibilityHidden(true)
                    }
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .top, spacing: 16) { counters.fixedSize(horizontal: true, vertical: false) }
                        VStack(alignment: .leading, spacing: 10) { counters }
                    }
                    Text("\(fleet.online) online · \(fleet.offline) offline")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    if fleet.unknown > 0 {
                        Text("\(fleet.unknown) unknown").foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("fleet.attention")
            ForEach(monitor.attention.concerns.prefix(3)) { concern in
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
        if !split {
            FleetDashboard()
            FleetTrendView()
        }
    }
    @ViewBuilder private var counters: some View {
        counter("Issues", count: monitor.attention.count,
                color: monitor.attention.critical > 0 ? BrandColors.critical :
                    (monitor.attention.count > 0 ? BrandColors.warning : .primary))
        counter("Affected devices", count: monitor.attention.affected.count, color: .primary)
    }

    private func counter(_ title: LocalizedStringKey, count: Int, color: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(count.formatted()).font(.title.bold()).foregroundStyle(color).monospacedDigit()
            Text(title).font(.subheadline).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

}

private struct AttentionSections: View {
    @Environment(Monitor.self) private var monitor
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @State private var order = [DeviceKey]()
    @State private var request = 0
    @State private var consumed = 0
    @State private var checking = false
    @State private var generation = UUID()
    @Environment(\.scenePhase) private var phase
    @Environment(\.visibleStack) private var visibleStack
    private struct Check: Hashable {
        let active: Bool
        let request: Int
        let online: [DeviceKey]
    }
    private var check: Check {
        Check(active: phase == .active && visibleStack && router.area == .attention &&
              (router.currentDestination == nil || (router.layout.split && router.columns != .detailOnly)) &&
              monitor.confirmed && !monitor.accessDenied,
              request: request, online: monitor.fleet.devices.filter { $0.state == .online }.map(\.key))
    }
    @Environment(WindowRouter.self) private var router
    private var groups: [String] {
        Set(monitor.fleet.devices.compactMap(\.group)).sorted()
    }
    private var queue: [Concern] {
        guard let group = router.attentionGroup, groups.contains(group) else { return monitor.attention.concerns }
        return monitor.attention.concerns.filter { $0.device.group == group }
    }
    private var currentOrder: [DeviceKey] { queue.map(\.id) }
    private var ordered: [Concern] {
        if !voiceOver || order.isEmpty { return queue }
        let known = Set(order)
        let visible = Set(currentOrder)
        return order.filter { visible.contains($0) }.compactMap { monitor.attention.byDevice[$0] }
            + queue.filter { !known.contains($0.id) }
    }

    var body: some View {
        @Bindable var router = router
        let task = check
        Section {
            if monitor.fleet.online > 0 {
                ProgressView(value: Double(monitor.coverage), total: Double(monitor.fleet.online)) {
                    Text("Checked \(monitor.coverage) of \(monitor.fleet.online) online devices")
                }
                if let until = monitor.detailRetry, until > .now {
                    Label("Check delayed. Retry after the server cool-down.", systemImage: "clock")
                        .foregroundStyle(BrandColors.warning)
                } else if !monitor.failedChecks.isEmpty {
                    Label("Some readings could not be refreshed", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(BrandColors.warning)
                }
                Button {
                    request += 1
                } label: {
                    if checking { ProgressView("Checking devices") }
                    else { Label("Check all devices", systemImage: "arrow.clockwise") }
                }
                .disabled(checking || !monitor.confirmed)
            }
            if monitor.fleet.unknown > 0 {
                Label("\(monitor.fleet.unknown) unknown", systemImage: "questionmark.circle")
            }
        } header: { Text("Detailed checks") }
        .task(id: task) {
            let id = UUID()
            generation = id
            checking = false
            guard task.active else { return }
            var full = task.request > consumed
            consumed = task.request
            while !Task.isCancelled {
                checking = true
                await monitor.checkDetails(all: full)
                guard id == generation else { return }
                checking = false
                full = false
                do { try await Task.sleep(for: .seconds(65)) } catch { return }
            }
        }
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
            } else if !monitor.fleet.hasReadings || monitor.fleet.unknown > 0 || monitor.coverage < monitor.fleet.online {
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
                    ($0.device.state == .offline ? nil : $0.leading.severity) == severity
                }
                if !entries.isEmpty {
                    Section(severity?.label ?? String(localized: "Offline devices")) {
                        ForEach(entries) { concern in
                            DeviceButton(device: concern.device, showReading: false)
                            if let last = monitor.detailReadings[concern.id]?.date {
                                LabeledContent("Last detail check") { Text(last, style: .relative) }
                                    .font(.caption).foregroundStyle(.secondary)
                            }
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
                    .foregroundStyle(device.state == .offline ? BrandColors.offline :
                                     (issue.severity == .critical ? BrandColors.critical : BrandColors.warning))
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("issue.\(device.deviceId).\(issue.id)")
    }
}

struct ReportAge: View {
    let device: DeviceSummary

    var body: some View {
        Group {
            if let time = device.lastSeenAt {
                if time > Date.now.addingTimeInterval(30) {
                    Text("Report time is in the future")
                } else if device.state != .online {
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

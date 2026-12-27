import SwiftUI

extension EnvironmentValues {
    @Entry var fleetTime = Date.now
    @Entry var refreshingFleet = false
}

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

    @Environment(\.scenePhase) private var phase
    @Environment(\.displayConfirmed) private var verified
    @Environment(\.visibleStack) private var visibleStack
    @State private var pulling = false
    @State private var now = Date.now
    @State private var checks = DetailChecks()
    @State private var restorePending = true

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
            if split {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { Task { await monitor.refresh() } } label: {
                        Label("Refresh", systemImage: "arrow.clockwise")
                    }
                    .disabled(monitor.refreshing || monitor.accessDenied)
                    .retryCooldown(monitor.cooldown)
                }
            }
        }
    }

    private enum Restoration: Equatable {
        case waiting, top, row(DeviceKey)
    }

    private var restoration: Restoration {
        guard restorePending, tab == router.selection, !monitor.fleet.devices.isEmpty else { return .waiting }
        guard let key = router.scrollAnchors[tab] ?? router.currentDestination?.deviceKey else { return .top }
        let visible: Bool
        switch tab {
        case .fleet:
            visible = monitor.preferences.isPinned(key) || monitor.attention.concerns.prefix(3).contains { $0.id == key }
        case .devices:
            let groups = router.groups(in: monitor.fleet, preferences: monitor.preferences, affected: monitor.attention.affected)
            visible = groups.contains { group in
                (!router.search.isEmpty || !router.collapsedGroups.contains(group.id)) &&
                    group.devices.contains { $0.key == key }
            }
        case .attention:
            visible = monitor.attention.byDevice[key].map {
                router.attentionGroup == nil || $0.device.group == router.attentionGroup
            } ?? false
        }
        if visible, monitor.fleet[key] != nil { return .row(key) }
        // Cached lists can precede the device referenced by a restored path.
        return verified || monitor.problem != nil ? .top : .waiting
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
        let clockActive = phase == .active && visibleStack && tab == router.selection &&
            (router.currentDestination == nil || (split && router.columns != .detailOnly))
        let check = checks.input(active: tab == .attention && clockActive, monitor: monitor)
        return ScrollViewReader { proxy in
            List(selection: split && tab == .devices ? selected : nil) {
                if tab != .attention { OverviewControls(tab: tab) }
                if tab != .attention || monitor.problem != nil || !verified { CheckSection() }
                if tab == .attention, let scope = monitor.session?.id {
                    AlertCenterSection(scope: scope, active: clockActive)
                        .id(scope)
                }
                if monitor.fleet.devices.isEmpty && !verified {
                    if monitor.problem == nil {
                        InventoryPlaceholder(busy: monitor.refreshing && !pulling)
                    }
                } else if monitor.fleet.devices.isEmpty {
                    ContentUnavailableView("No devices", systemImage: "desktopcomputer",
                                           description: Text("Devices appear here after an agent reports to the Hub."))
                    Button("Refresh") { Task { await monitor.refresh() } }
                        .disabled(monitor.refreshing || monitor.accessDenied)
                        .retryCooldown(monitor.cooldown)
                } else {
                    switch tab {
                    case .fleet: FleetSections(split: split)
                    case .devices: DirectorySections()
                    case .attention: AttentionSections(checks: checks)
                    }
                }
            }
            .accessibilityIdentifier("collection." + tab.rawValue)
            .environment(\.fleetTime, max(now, monitor.checkedAt ?? .distantPast))
            .environment(\.refreshingFleet, pulling)
            .task(id: clockActive) {
                guard clockActive else { return }
                while !Task.isCancelled {
                    now = .now
                    do { try await Task.sleep(for: .seconds(30)) } catch { return }
                }
            }
            .task(id: check) { await checks.run(check, monitor: monitor) }
            .coordinateSpace(name: "directory-scroll")
            .onPreferenceChange(DeviceOffsets.self) { offsets in
                guard !restorePending, revision == router.layoutRevision, tab == router.selection, !router.showingSettings else { return }
                let top = offsets.filter { $0.value >= -20 }.min { $0.value < $1.value }
                // Do not jump past the summary if the first device is still far below the title.
                if let top { router.scrollAnchors[tab] = top.value < 140 ? top.key : nil }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(20)
            .refreshable {
                guard !pulling, phase == .active else { return }
                pulling = true
                defer { pulling = false }
                await monitor.refresh()
            }
            .onChange(of: restoration, initial: true) { _, target in
                guard restorePending, target != .waiting else { return }
                restorePending = false
                if case .row(let key) = target {
                    proxy.scrollTo(key, anchor: router.scrollAnchors[tab] == key ? .top : .center)
                }
            }
            .onChange(of: router.currentDestination?.deviceKey) { _, key in
                if split, !restorePending, let key { proxy.scrollTo(key, anchor: .center) }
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
        let showMode = !router.layout.split || router.columns != .all
        let filtered = router.filter != .all || router.status != nil || router.resource != nil
        if showMode {
            Picker("Overview", selection: Binding(
                get: { router.overviewMode }, set: { router.selection = $0 }
            )) {
                Text("Summary").tag(CollectionTab.fleet)
                Text("Devices").tag(CollectionTab.devices)
            }
            .designChoicePicker(accessibilitySize: type.isAccessibilitySize || router.layout.split)
            .accessibilityIdentifier("overview.mode")
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 2, leading: 0, bottom: 2, trailing: 0))
        }
        if tab == .devices, !monitor.fleet.devices.isEmpty {
            if filtered {
                HStack {
                    Text([router.filter.label, router.status?.label, router.resource?.title]
                        .compactMap { $0 }.joined(separator: " · "))
                    Spacer()
                    Button("Clear Filters") { router.resetFilters() }
                }
                .font(.subheadline)
            }
            if router.wantsOverview {
                LabeledContent("Trends") { OverviewRange() }
                if monitor.fleet.devices.count > 30 && !router.investigation.requestedLargeOverview {
                    Button(tr("Load comparison")) { router.investigation.requestedLargeOverview = true }
                } else {
                    OverviewStatus()
                }
            }
        }
    }
}

struct OverviewRange: View {
    @Environment(WindowRouter.self) private var router

    var body: some View {
        @Bindable var state = router.investigation
        Picker("Overview range", selection: $state.overviewWindow) {
            ForEach([HistoryWindow.fiveMinutes, .hour, .day], id: \.self) { window in
                Text(window.rawValue).tag(window)
            }
        }
        .pickerStyle(.menu)
        .labelsHidden()
        .accessibilityIdentifier("overview.range")
        .accessibilityValue(Text(verbatim: state.overviewWindow.rawValue))
    }
}

struct OverviewStatus: View {
    @Environment(WindowRouter.self) private var router
    @Environment(Monitor.self) private var monitor

    var body: some View {
        let state = router.investigation
        let page = state.overview
        if page.matches(state.overviewKey, scope: monitor.session?.id), let failure = page.failure {
            ReadStatus(page: page, failure: failure, retained: page.value != nil) { state.overviewRetry += 1 }
        }
    }
}

private extension View {
    @MainActor func inventoryRefreshAction(_ monitor: Monitor) -> some View {
        accessibilityAction(named: Text("Refresh")) {
            guard !monitor.refreshing, !monitor.accessDenied else { return }
            Task { await monitor.refresh() }
        }
    }
}

private struct CheckSection: View {
    @Environment(Monitor.self) private var monitor
    @Environment(\.displayConfirmed) private var verified

    var body: some View {
        if monitor.checkedAt != nil || monitor.problem != nil {
            VStack(alignment: .leading, spacing: 5) {
                if let date = monitor.checkedAt {
                    let time = Calendar.current.isDateInToday(date) ? date.formatted(date: .omitted, time: .shortened)
                        : date.formatted(date: .abbreviated, time: .shortened)
                    Text(verified ? String(localized: "Checked at \(time)") : String(localized: "Last checked \(time)"))
                        .font(.footnote.monospacedDigit())
                        .inventoryRefreshAction(monitor)
                        .foregroundStyle(.secondary)
                }
                if let error = monitor.problem {
                    Label(error.message, systemImage: "exclamationmark.triangle").font(.callout)
                    Button("Try Again") { Task { await monitor.refresh() } }
                        .disabled(monitor.refreshing || monitor.accessDenied)
                        .retryCooldown(monitor.cooldown)
                        .buttonStyle(.borderless)
                }
            }
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 2, leading: 4, bottom: 4, trailing: 4))
            .environment(\.defaultMinListRowHeight, 24)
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
                    if fleet.online == 0 && fleet.offline > 0 {
                        Text("0 online alerts · \(fleet.offline) offline").font(.subheadline)
                    } else {
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .top, spacing: 16) { counters.fixedSize(horizontal: true, vertical: false) }
                            VStack(alignment: .leading, spacing: 10) { counters }
                        }
                        Text("\(fleet.online) online · \(fleet.offline) offline")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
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

/// Owned by the list, so scrolling the coverage row offscreen doesn't
/// cancel the check or start another 65-second loop.
@MainActor @Observable
final class DetailChecks {
    struct Input: Hashable {
        let active: Bool
        let scope: UUID?
        let request: Int
        let online: Set<DeviceKey>
    }

    private var request = 0
    private var manualKeys: Set<DeviceKey>?
    var checking: Bool { manualKeys != nil }
    private var consumed = 0

    private func online(_ monitor: Monitor) -> Set<DeviceKey> {
        Set(monitor.fleet.devices.lazy.filter { $0.state == .online }.map(\.key))
    }

    func input(active: Bool, monitor: Monitor) -> Input {
        // Only automatic checks restart on membership changes. Keep the manual
        // task attached until it finishes, unless the scene or session changes.
        let enabled = active && monitor.confirmed && !monitor.accessDenied
        return Input(active: enabled, scope: monitor.session?.id, request: request,
                     online: manualKeys ?? (enabled ? online(monitor) : []))
    }

    func checkAll(monitor: Monitor) {
        guard !checking else { return }
        manualKeys = online(monitor)
        request += 1
    }

    func run(_ input: Input, monitor: Monitor) async {
        guard !Task.isCancelled, input.request == request else { return }
        var full = input.request > consumed
        consumed = input.request
        guard input.active, !input.online.isEmpty, input.scope == monitor.session?.id else {
            manualKeys = nil
            return
        }
        while !Task.isCancelled, input.scope == monitor.session?.id {
            await monitor.checkDetails(all: full)
            guard input.request == request else { return }
            if full { manualKeys = nil }
            full = false
            do { try await Task.sleep(for: .seconds(65)) } catch { return }
        }
    }
}

private struct AttentionSections: View {
    let checks: DetailChecks
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.displayConfirmed) private var verified
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.fleetTime) private var now
    @State private var order = [DeviceKey]()

    private func ordered(_ queue: [Concern]) -> [Concern] {
        if !voiceOver || order.isEmpty { return queue }
        let known = Set(order)
        let visible = Set(queue.map(\.id))
        return order.filter { visible.contains($0) }.compactMap { monitor.attention.byDevice[$0] }
            + queue.filter { !known.contains($0.id) }
    }

    var body: some View {
        @Bindable var router = router
        let groups = Set(monitor.fleet.devices.compactMap(\.group).filter { !$0.isEmpty }).sorted()
        let selected = router.attentionGroup.flatMap { groups.contains($0) ? $0 : nil }
        // Detail checks may finish between list clock ticks. Evaluate freshness
        // at render time so the just-arrived reading isn't treated as future.
        let summary = AttentionSummary(fleet: monitor.fleet, attention: monitor.attention, group: selected,
                                       details: monitor.detailReadings, failures: monitor.failedChecks, now: .now)
        let currentOrder = summary.queue.map(\.id)
        Section {
            if !groups.isEmpty {
                Picker("Groups", selection: $router.attentionGroup) {
                    Text("All groups").tag(nil as String?)
                    ForEach(groups, id: \.self) { Text($0).tag(Optional($0)) }
                }
                .pickerStyle(.menu)
            }
            AttentionCounts(summary: summary)
            if summary.online > 0 { coverage(summary) }
            if summary.unknown > 0 {
                Label("\(summary.unknown) unknown", systemImage: "questionmark.circle")
            }
            if voiceOver, !order.isEmpty, order != currentOrder {
                Button("Ranking changed. Update order") { order = currentOrder }
            }
        }
        .onChange(of: selected, initial: true) { _, _ in order = currentOrder }
        .onChange(of: voiceOver) { _, _ in order = currentOrder }
        if summary.queue.isEmpty {
            if !verified {
                ContentUnavailableView("Check needed", systemImage: "clock")
            } else if !summary.complete {
                ContentUnavailableView("Incomplete readings", systemImage: "questionmark.circle",
                                       description: Text("Some devices have no usable readings."))
            } else {
                ContentUnavailableView("No issues reported", systemImage: "checkmark.circle")
            }
        } else {
            let queue = ordered(summary.queue)
            ForEach([WidgetSeverity.critical, .warning, nil], id: \.self) { severity in
                let entries = queue.filter {
                    ($0.device.state == .offline ? nil : $0.leading.severity) == severity
                }
                if !entries.isEmpty {
                    Section(severity?.label ?? String(localized: "Offline devices")) {
                        ForEach(entries) { concern in
                            DeviceButton(device: concern.device, showReading: false)
                            if concern.device.state == .online {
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

    @ViewBuilder private func coverage(_ summary: AttentionSummary) -> some View {
        let cooling = (monitor.detailRetry ?? .distantPast) > now
        ProgressView(value: Double(summary.checked), total: Double(summary.online)) {
            Text("Checked \(summary.checked) of \(summary.online) online devices")
        }
        if cooling {
            Label("Check delayed. Retry after the server cool-down.", systemImage: "clock")
                .foregroundStyle(BrandColors.warning)
        } else if summary.failed {
            Label("Some readings could not be refreshed", systemImage: "exclamationmark.triangle")
                .foregroundStyle(BrandColors.warning)
        }
        Button { checks.checkAll(monitor: monitor) } label: {
            HStack {
                Label("Check all devices", systemImage: "arrow.clockwise")
                Spacer()
                ProgressSlot(busy: checks.checking)
            }
        }
        .disabled(checks.checking || !monitor.confirmed || cooling)
    }
}

private struct AttentionCounts: View {
    let summary: AttentionSummary
    @Environment(Monitor.self) private var monitor
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        ViewThatFits(in: .horizontal) {
            if !type.isAccessibilitySize {
                HStack(spacing: 8) { counts(stacked: false) }
            }
            VStack(spacing: 10) { counts(stacked: true) }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("attention.counts")
        .inventoryRefreshAction(monitor)
    }

    @ViewBuilder private func counts(stacked: Bool) -> some View {
        count(WidgetSeverity.critical.label, "exclamationmark.octagon", summary.critical, BrandColors.critical, stacked)
        count(WidgetSeverity.warning.label, "exclamationmark.triangle", summary.warning, BrandColors.warning, stacked)
        count(WidgetStatus.offline.label, WidgetStatus.offline.symbol, summary.offline, BrandColors.offline, stacked, devices: true)
    }

    private func count(_ title: String, _ icon: String, _ number: Int, _ color: Color,
                       _ stacked: Bool, devices: Bool = false) -> some View {
        // List's automatic Label style reserves a leading column for every
        // icon. Three of those columns can squeeze a title down to one letter.
        let label = HStack(spacing: 4) {
            Image(systemName: icon).accessibilityHidden(true)
            Text(title)
        }
        .font(.footnote.weight(.medium))
        let text = if devices {
            number == 1 ? String(localized: "1 device") : String(localized: "\(number) devices")
        } else {
            number == 1 ? String(localized: "1 alert") : String(localized: "\(number) alerts")
        }
        let value = Text(text).font(.headline.monospacedDigit())
        return Group {
            if stacked {
                LabeledContent { value } label: { label }
            } else {
                VStack(spacing: 6) {
                    label.fixedSize()
                    value.fixedSize()
                }
                .frame(maxWidth: .infinity)
            }
        }
        .foregroundStyle(number == 0 ? Color.secondary : color)
        .accessibilityElement(children: .combine)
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
            if showName && device.state == .offline {
                FleetDeviceLabel(device: device, pinned: false)
            } else {
                Label {
                    VStack(alignment: .leading, spacing: 4) {
                        if showName { Text(monitor.fleet.name(of: device)).font(.headline) }
                        Text(issue.label)
                        if showName { ReportAge(device: device) }
                    }
                    .foregroundStyle(.primary)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                } icon: {
                    Image(systemName: issue.symbol)
                        .foregroundStyle(issue.severity == .critical ? BrandColors.critical : BrandColors.warning)
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("issue.\(device.deviceId).\(issue.id)")
    }
}

struct ReportAge: View {
    let device: DeviceSummary

    @Environment(\.fleetTime) private var now

    var body: some View {
        Text(device.recordLabel(now: now))
            .accessibilityLabel(device.recordLabel(now: now, absolute: true))
            .font(.caption)
            .foregroundStyle(.secondary)
    }
}

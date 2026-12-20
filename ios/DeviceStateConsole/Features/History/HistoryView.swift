import SwiftUI

struct HistoryView: View {
    let key: DeviceKey
    let resource: Resource
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.scenePhase) private var phase
    @State private var page = ReadPage<MetricsResponse>()
    @State private var retry = 0
    @State private var traces: [Trace] = []

    private var destination: Destination { .history(key, resource) }
    private var selection: HistorySelection {
        get { router.investigation.history[destination] ?? HistorySelection() }
        nonmutating set { router.investigation.history[destination] = newValue }
    }
    private var active: Bool {
        phase == .active && !router.showingSettings && router.currentDestination == destination
    }

    var body: some View {
        List {
            Section {
                if let device = monitor.fleet[key] {
                    Label(monitor.fleet.name(of: device), systemImage: device.state.symbol)
                    if let value = device.percentage(resource), device.state == .online {
                        ReadingRow(tr("Last report"), ReadingUnit.percent.format(value))
                    }
                    if let date = device.lastSeenAt {
                        Text(date, format: .dateTime.year().month().day().hour().minute().second())
                            .foregroundStyle(.secondary)
                    }
                }
                Picker(tr("Time range"), selection: Binding(
                    get: { selection.window }, set: { selection.window = $0; selection.cursor = nil }
                )) {
                    ForEach(HistoryWindow.allCases, id: \.self) { range in
                        Text(range.rawValue).tag(range)
                    }
                }
                .accessibilityIdentifier("history.range")
            }
            ReadStatus(failure: page.failure, waiting: page.value == nil) { retry += 1 }
            if let response = page.value, DeviceKey(response.device.deviceId) == key,
               HistoryWindow(wire: response.window) == selection.window {
                content(response)
            }
        }
        .navigationTitle(resource.title)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { retry += 1 }
        .readMetrics(page, monitor: monitor, device: key, window: selection.window, active: active, retry: retry)
    }

    @ViewBuilder private func content(_ response: MetricsResponse) -> some View {
        let choices = response.choices(for: resource)
        if let choice = choices.first(where: { $0.id == selection.metric }) ?? choices.first {
            let sources = choice.selected(selection.sources)
            let threshold = choice.name == "Usage" && sources.first?.instance == nil
                ? monitor.preferences.thresholds[resource] : nil
            Section {
                Picker(tr("Metric"), selection: Binding(get: { choice.id }, set: { metric in
                    traces = []
                    selection.metric = metric
                    selection.sources = []
                    selection.cursor = nil
                })) {
                    ForEach(choices) { item in Text(tr(item.name)).tag(item.id) }
                }
                .accessibilityIdentifier("history.metric")
                if sources.isEmpty {
                    Text(tr("This hardware is no longer available. Select another source."))
                } else {
                    TraceChart(traces: traces, unit: choice.unit, thresholds: threshold,
                               cursor: Binding(get: { selection.cursor }, set: { selection.cursor = $0 }))
                    ForEach(sources) { source in
                        ReadingRow(source.instance == nil ? tr(source.name) : source.name, source.condition.title)
                    }
                    if let quality = response.provenance?.metricQuality?[choice.key] {
                        if let when = quality.observedAt {
                            ReadingRow(tr("Observed"), when.formatted(date: .abbreviated, time: .standard))
                        }
                        if let origin = quality.source { ReadingRow(tr("Source"), origin) }
                        if let reason = quality.reason { Text(reason).foregroundStyle(.secondary) }
                    }
                }
            } footer: {
                Text(cadence + " · " + response.rangeStart.formatted(date: .abbreviated, time: .shortened)
                     + " – " + response.rangeEnd.formatted(date: .abbreviated, time: .shortened))
            }
            .task(id: TraceRequest(end: response.rangeEnd, window: response.window,
                                   metric: choice.id, sources: sources.map(\.id))) {
                let prepared = await Task.detached(priority: .userInitiated) {
                    sources.map { source in
                        Trace(id: source.id, name: source.instance == nil ? tr(source.name) : source.name,
                              points: source.samples)
                    }
                }.value
                if !Task.isCancelled { traces = prepared }
            }
            if choice.sources.count > 1 || !selection.sources.isEmpty {
                Section {
                    ForEach(choice.sources) { source in
                        let selected = sources.contains { $0.id == source.id }
                        Button {
                            var next = sources.map(\.id)
                            if selected { next.removeAll { $0 == source.id } }
                            else { next.append(source.id) }
                            traces = []
                            selection.sources = next
                            selection.cursor = nil
                        } label: {
                            LabeledContent(source.instance == nil ? tr(source.name) : source.name) {
                                if selected { Image(systemName: "checkmark") }
                            }
                        }
                        .disabled(selected ? sources.count == 1 : sources.count >= 3)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                    }
                } header: { Text(tr("Compare up to three sources")) }
            }
            HardwareDetails(response: response, resource: resource)
        } else {
            Text(tr("No observations in this range"))
            HardwareDetails(response: response, resource: resource)
        }
    }

    private var cadence: String {
        switch selection.window {
        case .minute, .fiveMinutes: tr("Reported samples")
        case .quarterHour, .hour, .sixHours, .day: tr("One-minute buckets")
        default: tr("Hourly buckets")
        }
    }

    private struct TraceRequest: Hashable {
        let end: Date
        let window, metric: String
        let sources: [String]
    }
}

struct FleetTrendView: View {
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.scenePhase) private var phase
    @State private var page = ReadPage<OverviewMetricsResponse>()
    @State private var retry = 0
    @State private var traces: [Trace] = []

    private var state: Investigation { router.investigation }
    private var active: Bool {
        phase == .active && !router.showingSettings && router.selection == .fleet
            && router.currentDestination == nil && monitor.confirmed && !monitor.fleet.devices.isEmpty
            && (monitor.fleet.devices.count <= 30 || state.requestedLargeOverview)
    }

    var body: some View {
        @Bindable var state = self.state
        Section {
            if monitor.fleet.devices.count > 30 && !state.requestedLargeOverview {
                Button(tr("Load comparison")) { state.requestedLargeOverview = true }
            } else if !monitor.fleet.devices.isEmpty {
                Picker(tr("Metric"), selection: $state.fleetMetric) {
                    ForEach(FleetMetric.allCases, id: \.self) { Text(tr($0.rawValue)).tag($0) }
                }
                .onChange(of: state.fleetMetric) { _, _ in
                    traces = []
                    state.fleetCursor = nil
                }
                ReadStatus(failure: page.failure, waiting: page.value == nil && active) { retry += 1 }
                if let value = page.value {
                    let devices = value.instances.filter { monitor.fleet[DeviceKey($0.deviceId)] != nil }
                    let preferred = monitor.preferences.pins.map(\.key)
                    let selected = selection(in: devices, preferred: preferred)
                    TraceChart(traces: traces, unit: state.fleetMetric.unit, thresholds: nil, cursor: $state.fleetCursor)
                        .task(id: ChartID(revision: page.revisionNumber, metric: state.fleetMetric, devices: selected)) {
                            let metric = state.fleetMetric
                            let fleet = monitor.fleet
                            let prepared = await Task.detached(priority: .userInitiated) {
                                selected.compactMap { key -> Trace? in
                                    guard let row = devices.first(where: { DeviceKey($0.deviceId) == key }),
                                          let device = fleet[key] else { return nil }
                                    return Trace(id: Data(key.rawValue.utf8).base64EncodedString(),
                                                 name: fleet.name(of: device), points: metric.samples(row))
                                }
                            }.value
                            if !Task.isCancelled { traces = prepared }
                        }
                    Menu(tr("Compare devices")) {
                        ForEach(devices, id: \.key) { row in
                            let included = selected.contains(row.key)
                            Button {
                                state.comparison = included ? selected.filter { $0 != row.key } : selected + [row.key]
                                state.fleetCursor = nil
                            } label: {
                                let name = monitor.fleet[row.key].map { monitor.fleet.name(of: $0) } ?? row.hostname
                                if included { Label(name, systemImage: "checkmark") } else { Text(name) }
                            }
                            .disabled(included ? selected.count == 1 : selected.count >= 3)
                        }
                    }
                }
            }
        } header: { Text(tr("Last five minutes")) }
        .task(id: QueryTask(key: .overview, active: active, retry: retry)) {
            guard active else { return }
            await page.load(.overview, monitor: monitor, repeatEvery: 15) { hub, scope in
                try await hub.overview(scope: scope, window: "5m", pointBudget: 120)
            }
        }
    }

    private func selection(in rows: [OverviewInstanceSeries], preferred: [DeviceKey]) -> [DeviceKey] {
        let available = rows.map(\.key)
        let requested = state.comparison.filter { available.contains($0) }
        if !requested.isEmpty { return requested }
        let pins = preferred.filter { available.contains($0) }
        return Array((pins.isEmpty ? available : pins).prefix(2))
    }

    private struct ChartID: Hashable {
        let revision: UUID
        let metric: FleetMetric
        let devices: [DeviceKey]
    }
}

private extension OverviewInstanceSeries {
    var key: DeviceKey { DeviceKey(deviceId) }
}

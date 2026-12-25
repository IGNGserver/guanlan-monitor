import SwiftUI

struct HistoryView: View {
    let key: DeviceKey
    let resource: Resource
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.visibleStack) private var visibleStack
    @Environment(\.scenePhase) private var phase
    private var page: ReadPage<MetricsResponse> {
        let dashboard = router.investigation.dashboard(for: key)
        return dashboard.window == selection.window ? dashboard.page : router.investigation.historyPage
    }
    @State private var retry = 0
    @State private var pulling = false
    @State private var preparation = ChartPreparation<ChartRequest, ChartPresentation>()

    @State private var choosingRange = false

    private var destination: Destination { .history(key, resource) }
    private var selection: HistorySelection { router.investigation.selection(for: destination) }
    private var active: Bool {
        phase == .active && visibleStack && !router.showingSettings && router.currentDestination == destination
            && monitor.fleet[key] != nil
    }

    var body: some View {
        let target = monitor.metricsKey(key, selection.window)
        let scope = monitor.session?.id
        let matching = page.matches(target, scope: scope)
        let response = page.metrics(for: key, window: selection.window, monitor: monitor)
        let owner = page
        List {
            Section {
                if let device = monitor.fleet[key] {
                    Label(monitor.fleet.name(of: device), systemImage: device.state.symbol)
                    if let value = device.percentage(resource), device.state == .online {
                        ReadingRow(tr("Last report"), ReadingUnit.percent.format(value))
                    }
                    ReadingRow(device.state == .online ? tr("Observed") : tr("Hub record"),
                               RecordTime.absolute(device.lastSeenAt, now: .now))
                        .foregroundStyle(.secondary)
                }
                ChartRangePicker(window: Binding(
                    get: { selection.window }, set: { selection.window = $0; selection.cursor = nil }
                ), advanced: true)
            }
            if monitor.fleet[key] == nil {
                ContentUnavailableView(tr("Device unavailable"), systemImage: "desktopcomputer.trianglebadge.exclamationmark")
            } else {
                if matching, let failure = page.failure {
                    ReadStatus(page: page, failure: failure, retained: response != nil) { retry += 1 }
                }
                if let response {
                    content(response)
                } else if !matching || page.failure == nil {
                    LoadingRow(title: tr("Loading readings"), busy: matching && page.loading && !pulling,
                               started: matching ? page.started : nil, chart: true)
                }
            }
        }
        .readablePanel(DesignMetrics.wideMaxWidth)
        .navigationTitle(resource.title)
        .toolbar {
            if router.layout.split {
                ToolbarItem(placement: .primaryAction) {
                    Button { choosingRange = true } label: {
                        Label(tr("Time range"), systemImage: "calendar.badge.clock")
                    }
                    .accessibilityIdentifier("history.chooseRange")
                    .popover(isPresented: $choosingRange) {
                        ScrollView {
                            VStack(alignment: .leading) {
                                ForEach(HistoryWindow.allCases, id: \.self) { window in
                                    Button {
                                        selection.window = window
                                        selection.cursor = nil
                                        choosingRange = false
                                    } label: {
                                        HStack {
                                            Text(window.rawValue)
                                            Spacer()
                                            if selection.window == window { Image(systemName: "checkmark") }
                                        }.frame(minHeight: 44).contentShape(Rectangle())
                                    }
                                    .accessibilityIdentifier("history.choose." + window.rawValue)
                                }
                            }.padding()
                        }
                        .frame(idealWidth: 260, idealHeight: 380)
                        .presentationCompactAdaptation(.sheet)
                    }
                }
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            guard active, !pulling else { return }
            pulling = true
            defer { pulling = false }
            await owner.refresh(target, scope: scope)
        }
        .readMetrics(page, monitor: monitor, device: key, window: selection.window, active: active, retry: retry)
    }

    @ViewBuilder private func content(_ response: MetricsResponse) -> some View {
        let choices = response.choices(for: resource)
        if let choice = choices.first(where: { $0.id == selection.metric }) ?? choices.first {
            let sources = choice.selected(selection.sources)
            let threshold = choice.name == "Usage" && sources.first?.instance == nil
                ? monitor.preferences.thresholds[resource] : nil
            let request = ChartRequest(session: monitor.session?.id, device: key, revision: page.revisionNumber,
                                       window: selection.window, resource: resource, metric: choice.id, sources: sources.map(\.id),
                                       budget: monitor.constrained ? 120 : 240)
            Section {
                Picker(tr("Metric"), selection: Binding(get: { choice.id }, set: { metric in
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
                    if let prepared = preparation.ready, prepared.request.sameQuery(as: request) {
                        TraceChart(data: prepared.data, thresholds: threshold,
                                   cursor: Binding(get: { selection.cursor }, set: { selection.cursor = $0 }))
                    } else {
                        LoadingRow(title: tr("Loading readings"), busy: !pulling,
                                   started: preparation.ready?.request.revision == request.revision ? nil : page.started,
                                   chart: true)
                            .id(request)
                    }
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
            .task(id: request) {
                guard request.session == monitor.session?.id, request.revision == page.revisionNumber else { return }
                await preparation.load(request) {
                    response.historyChart(choice: choice, sources: sources, budget: request.budget)
                }
            }
            if choice.sources.count > 1 || !selection.sources.isEmpty {
                Section {
                    ForEach(choice.sources) { source in
                        let selected = sources.contains { $0.id == source.id }
                        Button {
                            var next = sources.map(\.id)
                            if selected { next.removeAll { $0 == source.id } }
                            else { next.append(source.id) }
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

}

struct ChartRangePicker: View {
    @Binding var window: HistoryWindow
    var advanced = false
    private let main: [HistoryWindow] = [.fiveMinutes, .hour, .sixHours, .day, .week]

    var body: some View {
        Group {
            if advanced { picker } else { picker.labelsHidden() }
        }
        .pickerStyle(.menu)
        .accessibilityIdentifier(advanced ? "history.range" : "dashboard.range")
        .accessibilityValue(Text(verbatim: window.rawValue))
    }

    private var picker: some View {
        Picker(tr("Time range"), selection: $window) {
            ForEach(main, id: \.self) { item in Text(item.rawValue).tag(item) }
            if advanced {
                Section(tr("More ranges")) {
                    ForEach(HistoryWindow.allCases.filter { !main.contains($0) }, id: \.self) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
            }
        }
    }
}

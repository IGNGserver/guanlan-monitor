import SwiftUI

/// A List section shared by the compact device view and a split detail pane.
/// DeviceView owns the one visible metrics subscription for both panels.
struct DeviceDashboardContent: View {
    let key: DeviceKey
    @Bindable var state: DashboardState
    let paneWidth: CGFloat
    let proxy: ScrollViewProxy
    let pulling: Bool
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.displayConfirmed) private var verified
    @Environment(\.reduceDesignMotion) private var reduceMotion
    @State private var preparation = ChartPreparation<ChartRequest, DashboardSnapshot>()

    private var page: ReadPage<MetricsResponse> { state.page }
    private var columns: Int {
        WorkspaceLayout.summaryColumns(width: paneWidth, accessibility: type.isAccessibilitySize)
    }
    private var request: ChartRequest {
        ChartRequest(session: monitor.session?.id, device: key, revision: page.revisionNumber,
                     window: state.window, resource: nil, metric: "dashboard", sources: [], budget: monitor.constrained ? 120 : 240)
    }
    private var response: MetricsResponse? {
        page.metrics(for: key, window: state.window, monitor: monitor)
    }

    var body: some View {
        let input = request
        let matching = page.matches(monitor.metricsKey(key, state.window), scope: input.session)
        Section {
            if matching, let failure = page.failure {
                ReadStatus(page: page, failure: failure, retained: response != nil) { state.retry += 1 }
            }
            if response != nil, let prepared = preparation.ready, prepared.request.sameQuery(as: input) {
                if page.failure == nil && (!verified || monitor.fleet[key]?.state != .online || monitor.fleet[key]?.hasRecentReport(at: .now) != true) {
                    Label(tr("Last reading"), systemImage: "clock")
                        .font(.footnote).foregroundStyle(BrandColors.warning)
                }
                if let issue = monitor.attention.byDevice[key], issue.device.state == .online {
                    ReadingRow(tr("Issues"), issue.issues.count.formatted())
                        .foregroundStyle(issue.leading.severity == .critical ? BrandColors.critical : BrandColors.warning)
                }
                kpis(prepared.data)
                rows(prepared.data, revision: prepared.request.revision)
            } else if response != nil || !matching || page.failure == nil {
                LazyVGrid(columns: kpiColumns, spacing: 10) {
                    ForEach([Resource.cpu, .memory, .disk, .network], id: \.self) { resource in
                        MonitorSurface(inset: 12) {
                            MonitorKPI(title: LocalizedStringKey(resource.title), value: "—", symbol: resource.symbol)
                        }
                    }
                }
                .accessibilityHidden(true)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0))
                LoadingRow(title: tr("Loading readings"), busy: matching && (page.loading || response != nil) && !pulling,
                           started: matching ? page.started : nil, chart: true, compact: true)
            }
        } header: {
            HStack {
                Text("Trends")
                Spacer()
                ChartRangePicker(window: $state.window)
            }
            .textCase(nil)
        }
        .task(id: input) {
            guard let response, input == request else { return }
            await preparation.load(input) {
                DashboardSnapshot(response: response, budget: input.budget)
            }
        }
    }

    private var kpiColumns: [GridItem] {
        let count = type.isAccessibilitySize ? 1 : (columns == 2 ? 4 : 2)
        return Array(repeating: GridItem(.flexible(), alignment: .top), count: count)
    }

    private func kpis(_ snapshot: DashboardSnapshot) -> some View {
        LazyVGrid(columns: kpiColumns, spacing: 10) {
            ForEach(snapshot.cards.prefix(4)) { card in
                Button {
                    state.focusedMetric = card.id
                    if reduceMotion { scroll(to: card.id, in: snapshot) }
                    else { withAnimation(.easeInOut(duration: 0.22)) { scroll(to: card.id, in: snapshot) } }
                } label: {
                    MonitorSurface(focused: state.focusedMetric == card.id, inset: 12) {
                        DashboardKPI(card: card, state: state)
                    }
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .accessibilityIdentifier("dashboard.kpi." + card.id.rawValue)
            }
        }
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0))
    }

    private func scroll(to resource: Resource, in snapshot: DashboardSnapshot) {
        guard let index = snapshot.cards.firstIndex(where: { $0.id == resource }) else { return }
        proxy.scrollTo(RowID(device: key, row: index / columns), anchor: .top)
    }

    private struct RowID: Hashable {
        let device: DeviceKey
        let row: Int
    }

    private func rows(_ snapshot: DashboardSnapshot, revision: UUID) -> some View {
        let rowCount = (snapshot.cards.count + columns - 1) / columns
        return ForEach(0..<rowCount, id: \.self) { row in
            let start = row * columns
            let cards = snapshot.cards[start..<min(snapshot.cards.count, start + columns)]
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top, spacing: 12) {
                    ForEach(cards) { card in
                        MonitorSurface(focused: state.focusedMetric == card.id, inset: 14) {
                            VStack(alignment: .leading, spacing: 8) {
                                Button { inspect(card) } label: {
                                    HStack {
                                        Label(card.id.title, systemImage: card.id.symbol).font(.headline)
                                        Spacer()
                                        Image(systemName: columns == 1 ? "chevron.forward" :
                                                (state.expandedMetric == card.id ? "chevron.up" : "chevron.down"))
                                    }
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .hoverEffect(.highlight)
                                .accessibilityIdentifier("dashboard.metric." + card.id.rawValue)
                                if !card.details.isEmpty {
                                    Text(card.details.joined(separator: " · "))
                                        .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                                }
                                TraceChart(data: card.data, thresholds: threshold(for: card),
                                           cursor: $state.cursor, compact: true)
                                if let issue = card.conditions.first(where: { $0 != .direct }) {
                                    Text(issue.title).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
                if columns == 2, let expanded = cards.first(where: { $0.id == state.expandedMetric }) {
                    DashboardInspector(key: key, card: expanded, state: state, response: snapshot.response,
                                       revision: revision) { showHistory(expanded) }
                }
            }
            .id(RowID(device: key, row: row))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0))
        }
    }

    private func threshold(for card: DashboardSnapshot.Card) -> Threshold? {
        guard card.data.unit == .percent else { return nil }
        return monitor.preferences.thresholds[card.id]
    }

    private func inspect(_ card: DashboardSnapshot.Card) {
        state.focusedMetric = card.id
        if columns == 1 {
            showHistory(card)
        } else {
            state.expandedMetric = state.expandedMetric == card.id ? nil : card.id
        }
    }

    private func showHistory(_ card: DashboardSnapshot.Card) {
        let isFallback = card.id == .temperature && card.choices.first?.key == "cpuTemperature"
        let route = Destination.history(key, isFallback ? .cpu : card.id)
        if router.investigation.history[route] == nil {
            let source = state.sources[card.id]
            let choice = card.choices.first { option in
                option.unit == card.data.unit && option.sources.contains { source == nil || $0.id == source }
            }
            router.investigation.history[route] = HistorySelection(window: state.window, metric: choice?.id,
                                                                   sources: source.map { [$0] } ?? [], cursor: state.cursor)
        }
        router.push(route)
    }
}

/// Only the KPI values observe the shared timestamp, so moving it never
/// recreates the snapshot, changes the page query or triggers a refresh.
private struct DashboardKPI: View {
    let card: DashboardSnapshot.Card
    let state: DashboardState

    var body: some View {
        let reading = card.reading(at: state.cursor)
        let text = reading.value.map { card.data.unit.format($0) } ?? "—"
        let label = reading.partial && reading.value != nil ? card.id.title + " · " + tr("Partial data") : card.id.title
        return MonitorKPI(title: LocalizedStringKey(label), value: text,
                          symbol: card.id.symbol, tint: BrandColors.series(card.data.traces.first?.colorIndex ?? 0))
    }
}

private struct DashboardInspector: View {
    let key: DeviceKey
    let card: DashboardSnapshot.Card
    @Bindable var state: DashboardState
    let response: MetricsResponse
    let revision: UUID
    let open: () -> Void
    @Environment(Monitor.self) private var monitor
    @State private var preparation = ChartPreparation<ChartRequest, ChartPresentation>()

    var body: some View {
        MonitorSurface(focused: true) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Label(card.id.title, systemImage: card.id.symbol).font(.headline)
                    Spacer()
                    Button(tr("Reported history"), action: open)
                    Button { state.expandedMetric = nil } label: {
                        Label(tr("Close details"), systemImage: "xmark.circle")
                            .labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
                    }
                    .keyboardShortcut(.escape, modifiers: [])
                }
                if let choice = card.choices.first(where: { $0.unit == card.data.unit }), choice.sources.count > 1 {
                    sourceChart(choice)
                } else {
                    TraceChart(data: card.data,
                               thresholds: card.data.unit == .percent ? monitor.preferences.thresholds[card.id] : nil,
                               cursor: $state.cursor)
                }
            }
            .buttonStyle(.borderless)
        }
        .accessibilityIdentifier("dashboard.inspector")
    }

    @ViewBuilder private func sourceChart(_ choice: MetricChoice) -> some View {
        let selected = state.sources[card.id] ?? choice.sources.first?.id ?? ""
        let sources = choice.selected([selected])
        let request = ChartRequest(session: monitor.session?.id, device: key, revision: revision, window: state.window,
                                   resource: card.id, metric: choice.id, sources: [selected], budget: monitor.constrained ? 120 : 240)
        Picker(tr("Source"), selection: Binding(get: { selected }, set: { state.sources[card.id] = $0 })) {
            if sources.isEmpty { Text(tr("Unavailable")).tag(selected) }
            ForEach(choice.sources) { source in
                Text(source.instance == nil ? tr(source.name) : source.name).tag(source.id)
            }
        }
        .pickerStyle(.menu)
        .task(id: request) {
            await preparation.load(request) { [response] in
                response.historyChart(choice: choice, sources: sources, budget: request.budget)
            }
        }
        if sources.isEmpty {
            Text(tr("This hardware is no longer available. Select another source."))
        } else if let prepared = preparation.ready, prepared.request.sameQuery(as: request) {
            TraceChart(data: prepared.data, thresholds: sources.first?.instance == nil && choice.unit == .percent
                       ? monitor.preferences.thresholds[card.id] : nil, cursor: $state.cursor)
        } else {
            LoadingRow(title: tr("Preparing chart"), chart: true).id(request)
        }
    }
}

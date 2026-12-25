import SwiftUI

struct FleetTrendView: View {
    var deviceKeys: [DeviceKey]?
    @Environment(Monitor.self) private var monitor
    @Environment(\.refreshingFleet) private var pulling
    @Environment(\.displayConfirmed) private var verified
    @Environment(WindowRouter.self) private var router
    @State private var preparation = ChartPreparation<Request, FleetComparison>()
    private var state: Investigation { router.investigation }
    private var page: ReadPage<OverviewMetricsResponse> { state.overview }

    var body: some View {
        @Bindable var state = self.state
        let permitted = monitor.fleet.devices.count <= 30 || state.requestedLargeOverview
        let matching = page.matches(state.overviewKey, scope: monitor.session?.id)
        Section {
            if deviceKeys == nil && !permitted {
                Button(tr("Load comparison")) { state.requestedLargeOverview = true }
            } else if permitted && !monitor.fleet.devices.isEmpty {
                if deviceKeys == nil { OverviewStatus() }
                Picker(tr("Metric"), selection: $state.fleetMetric) {
                    ForEach(FleetMetric.allCases, id: \.self) { Text(tr($0.rawValue)).tag($0) }
                }
                .onChange(of: state.fleetMetric) { _, _ in state.fleetCursor = nil }
                if matching, let value = page.value, value.window == state.overviewWindow.rawValue {
                    comparison(value, state: state)
                } else if matching && page.loading && page.failure == nil {
                    LoadingRow(title: tr("Loading readings"), busy: !pulling, started: page.started, chart: true)
                } else if !verified {
                    Label(tr("Waiting for Hub validation"), systemImage: "clock")
                }
            }
        } header: {
            if deviceKeys == nil {
                HStack {
                    Text("Trends")
                    Spacer()
                    OverviewRange()
                }
                .textCase(nil)
            }
        }
    }

    private func comparison(_ value: OverviewMetricsResponse, state: Investigation) -> some View {
        @Bindable var state = state
        let fleet = monitor.fleet
        let allowed = deviceKeys.map { Set($0) }
        let keys = fleet.devices.filter { allowed?.contains($0.key) != false }.map(\.key)
        let request = Request(session: monitor.session?.id, revision: page.revisionNumber,
                              checked: monitor.checkedAt, window: state.overviewWindow,
                              metric: state.fleetMetric, devices: keys, manual: state.comparison,
                              preferred: monitor.preferences.pins.map(\.key))
        let prepared = preparation.ready
        let ready = prepared?.request.sameQuery(as: request) == true
        let selected = ready ? prepared?.data.selected ?? [] : []
        return Group {
            if let prepared, ready {
                let result = prepared.data
                TraceChart(data: result.chart,
                           thresholds: monitor.preferences.thresholds[request.metric.resource], cursor: $state.fleetCursor)
                VStack(alignment: .leading, spacing: 4) {
                    Text(tr("Devices shown") + " \(selected.count) / \(result.total)")
                    if result.missingCapacity > 0 {
                        Label(tr("Capacity unavailable") + " · \(result.missingCapacity)", systemImage: "questionmark.circle")
                    }
                    if result.partial {
                        Label(tr("Some samples only include one direction."), systemImage: "arrow.left.arrow.right")
                    }
                }
                .font(.footnote).foregroundStyle(.secondary)
            } else {
                LoadingRow(title: tr("Loading readings"), busy: !pulling,
                           started: prepared?.request.revision == request.revision ? nil : page.started, chart: true)
                    .id(request)
            }
            Menu {
                deviceChoices(keys, selected: selected)
            } label: {
                Label(tr("Compare devices"), systemImage: "rectangle.on.rectangle")
            }
            .accessibilityIdentifier("overview.compare")
        }
        .task(id: request) {
            guard request.session == monitor.session?.id, request.revision == page.revisionNumber else { return }
            await preparation.load(request) {
                FleetComparison(rows: value.instances, fleet: fleet, group: request.devices,
                                metric: request.metric, window: request.window, sampling: value.sampling,
                                manual: request.manual, preferred: request.preferred)
            }
        }
    }

    @ViewBuilder private func deviceChoices(_ keys: [DeviceKey], selected: [DeviceKey]) -> some View {
        Button(tr("Automatic selection")) { state.comparison = []; state.fleetCursor = nil }
        ForEach(keys, id: \.self) { key in
            if let device = monitor.fleet[key] {
                let included = selected.contains(key)
                Button {
                    state.comparison = included ? selected.filter { $0 != key } : selected + [key]
                    state.fleetCursor = nil
                } label: {
                    let name = monitor.fleet.name(of: device)
                    if included { Label(name, systemImage: "checkmark") } else { Text(name) }
                }
                .disabled(included ? selected.count == 1 : selected.count >= FleetComparison.limit)
            }
        }
    }

    private struct Request: Hashable, Sendable {
        let session: UUID?
        let revision: UUID
        let checked: Date?
        let window: HistoryWindow
        let metric: FleetMetric
        let devices, manual, preferred: [DeviceKey]

        func sameQuery(as other: Self) -> Bool {
            session == other.session && window == other.window && metric == other.metric &&
                devices == other.devices && manual == other.manual && preferred == other.preferred
        }
    }
}

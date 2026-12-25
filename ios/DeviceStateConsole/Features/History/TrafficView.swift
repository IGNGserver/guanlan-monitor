import SwiftUI

struct TrafficView: View {
    let key: DeviceKey
    @Environment(Monitor.self) private var monitor
    @Environment(WindowRouter.self) private var router
    @Environment(\.visibleStack) private var visibleStack
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var type
    private var page: ReadPage<TrafficCalendarResponse> { router.investigation.trafficPage }
    @State private var pulling = false
    @State private var choosingDate = false

    private var query: TrafficQuery {
        get { router.investigation.traffic[key] ?? .init() }
        nonmutating set { router.investigation.traffic[key] = newValue }
    }

    private var task: QueryTask {
        let active = phase == .active && visibleStack && !router.showingSettings && router.currentDestination == .traffic(key)
        return QueryTask(key: .traffic(key, query), active: active, retry: router.investigation.trafficRetry, scope: monitor.session?.id)
    }

    var body: some View {
        let request = task
        let matching = page.matches(request.key, scope: request.scope)
        let report = matching ? page.value : nil
        GeometryReader { proxy in
            let width = proxy.size.width
            let twoColumns = WorkspaceLayout.trafficSplit(width: width, accessibility: type.isAccessibilitySize)
            let pane = WorkspaceLayout.calendarWidth(width, split: twoColumns)
            let grid = WorkspaceLayout.calendarGrid(width: pane, type: type) && query.mode == .day
            HStack(spacing: 0) {
                List {
                    controls
                    if matching, let failure = page.failure {
                        ReadStatus(page: page, failure: failure, retained: report != nil) { router.investigation.trafficRetry += 1 }
                    } else if report == nil {
                        LoadingRow(title: tr("Loading readings"), busy: matching && page.loading && !pulling)
                    }
                    if let report {
                        if !twoColumns { totals(report) }
                        calendar(report, grid: grid)
                        if !twoColumns { records(report) }
                    }
                }
                .refreshable {
                    guard request.active, !pulling else { return }
                    pulling = true
                    defer { pulling = false }
                    await page.refresh(request.key, scope: request.scope)
                }
                if twoColumns {
                    Divider()
                    List {
                        if let report {
                            totals(report)
                            records(report)
                        } else {
                            ReadingRow(tr("Received"), "—")
                            ReadingRow(tr("Sent"), "—")
                            ReadingRow(tr("Total"), "—")
                        }
                    }
                    .frame(width: proxy.size.width * 0.46)
                }
            }
        }
        .readablePanel(DesignMetrics.wideMaxWidth)
        .navigationTitle(tr("Traffic calendar"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if router.layout.split {
                ToolbarItem(placement: .primaryAction) {
                    Button { choosingDate = true } label: {
                        Label(tr("Select period"), systemImage: "calendar")
                    }
                    .accessibilityIdentifier("traffic.date")
                    .popover(isPresented: $choosingDate) {
                        DatePicker(tr("Select period"), selection: Binding(
                            get: { query.selectedStart ?? query.anchor },
                            set: { date in
                                query = TrafficQuery(mode: query.mode, anchor: date)
                                choosingDate = false
                            }
                        ), in: ...Date.now, displayedComponents: .date)
                        .environment(\.calendar, TrafficQuery.calendar)
                        .environment(\.timeZone, TrafficQuery.calendar.timeZone)
                        .datePickerStyle(.graphical)
                        .padding()
                        .frame(idealWidth: 360)
                        .presentationCompactAdaptation(.sheet)
                    }
                }
            }
        }
        .task(id: request) {
            guard request.active, case .traffic(let device, let input) = request.key else { return }
            await page.load(request.key, monitor: monitor, repeatEvery: nil, retry: request.retry) { hub, scope in
                try await hub.traffic(scope: scope, deviceId: device.rawValue, mode: input.mode,
                                      anchor: input.anchor, selectedStart: input.selectedStart)
            }
        }
    }

    private var controls: some View {
        Section {
            Picker(tr("Period"), selection: Binding(
                get: { query.mode },
                set: { query = TrafficQuery(mode: $0, anchor: query.selectedStart ?? query.anchor) }
            )) {
                Text(tr("Day")).tag(TrafficCalendarMode.day)
                Text(tr("Week")).tag(TrafficCalendarMode.week)
                Text(tr("Month")).tag(TrafficCalendarMode.month)
            }
            .accessibilityIdentifier("traffic.mode")
            HStack {
                Button { query = query.page(-1) } label: {
                    Label(tr("Previous period"), systemImage: "chevron.backward")
                        .labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
                }
                Spacer()
                Text(query.anchor, format: query.mode == .month ? format.year() : format.year().month(.wide))
                    .multilineTextAlignment(.center)
                Spacer()
                Button { query = query.page(1) } label: {
                    Label(tr("Next period"), systemImage: "chevron.forward")
                        .labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
                }.disabled(query.page(1).anchor > .now)
            }
            .buttonStyle(.borderless)
            Button(tr("Today")) { query = TrafficQuery(mode: query.mode) }
        } footer: { Text(tr("Hub time · UTC+8 · Monday start")) }
    }

    private var format: Date.FormatStyle {
        Date.FormatStyle(calendar: TrafficQuery.calendar, timeZone: TrafficQuery.calendar.timeZone)
    }

    private func label(_ start: Date, _ end: Date) -> String {
        let day = format.year().month().day()
        if query.mode == .day { return start.formatted(day) }
        if query.mode == .month { return start.formatted(format.year().month(.wide)) }
        return start.formatted(day) + " – " + end.addingTimeInterval(-1).formatted(day)
    }

    private func totals(_ report: TrafficCalendarResponse) -> some View {
        Section(label(report.rangeStart, report.rangeEnd)) {
            if report.records.isEmpty && report.totalRxBytes == 0 && report.totalTxBytes == 0 {
                Label(tr("No observations in this range"), systemImage: "calendar.badge.exclamationmark")
                ReadingRow(tr("Received"), "—")
                    .accessibilityIdentifier("traffic.received")
                ReadingRow(tr("Sent"), "—")
            } else {
                ReadingRow(tr("Received"), ReadingUnit.bytes.format(report.totalRxBytes))
                    .accessibilityIdentifier("traffic.received")
                ReadingRow(tr("Sent"), ReadingUnit.bytes.format(report.totalTxBytes))
                ReadingRow(tr("Total"), ReadingUnit.bytes.format(report.totalTxBytes + report.totalRxBytes))
                let total = report.totalRxBytes + report.totalTxBytes
                if total > 0 {
                    ProgressView(value: report.totalRxBytes, total: total)
                        .tint(BrandColors.series(0))
                        .accessibilityLabel(tr("Received"))
                        .accessibilityValue(ReadingUnit.percent.format(100 * report.totalRxBytes / total))
                }
            }
        }
    }

    private func calendar(_ report: TrafficCalendarResponse, grid: Bool) -> some View {
        Section(tr("Select period")) {
            if grid {
                // A month is bounded. An eager grid lets List measure the whole row
                // without the lazy grid repeatedly invalidating its own height.
                Grid(horizontalSpacing: 0, verticalSpacing: 4) {
                    GridRow {
                        ForEach(Array(report.cells.prefix(7))) { cell in
                            Text(cell.rangeStart, format: format.weekday(.narrow))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    ForEach(Array(stride(from: 0, to: report.cells.count, by: 7)), id: \.self) { start in
                        GridRow {
                            ForEach(Array(report.cells.dropFirst(start).prefix(7))) { cell in
                                dayCell(cell)
                            }
                        }
                    }
                }
                .buttonStyle(.borderless)
            } else {
                ForEach(report.cells) { cell in
                    Button { query.selectedStart = cell.rangeStart } label: {
                        HStack {
                            if cell.isSelected { Image(systemName: "checkmark") }
                            ReadingRow(label(cell.rangeStart, cell.rangeEnd),
                                       ReadingUnit.bytes.format(cell.totalRxBytes + cell.totalTxBytes))
                        }
                    }
                    .disabled(cell.rangeStart > .now)
                    .accessibilityAddTraits(cell.isSelected ? .isSelected : [])
                }
            }
        }
    }

    private func dayCell(_ cell: TrafficCalendarCell) -> some View {
        Button { query.selectedStart = cell.rangeStart } label: {
            VStack(spacing: 1) {
                Text(cell.rangeStart, format: format.day())
                    .fontWeight(cell.isCurrentPeriod ? .bold : .regular)
                if cell.isSelected { Image(systemName: "checkmark").font(.caption) }
            }.frame(minWidth: 44, minHeight: 44)
        }
        .foregroundStyle(cell.isInPrimaryScope ? Color.primary : Color.secondary)
        .accessibilityLabel(label(cell.rangeStart, cell.rangeEnd))
        .accessibilityValue(ReadingUnit.bytes.format(cell.totalRxBytes + cell.totalTxBytes))
        .accessibilityAddTraits(cell.isSelected ? .isSelected : [])
        .disabled(cell.rangeStart > .now)
    }

    private func records(_ report: TrafficCalendarResponse) -> some View {
        Section {
            if report.records.isEmpty && (report.totalRxBytes > 0 || report.totalTxBytes > 0) {
                Text(tr("No observations in this range"))
            }
            ForEach(report.records.reversed(), id: \.timestamp) { sample in
                DisclosureGroup {
                    ReadingRow(tr("Received"), ReadingUnit.bytes.format(sample.rxBytes))
                    ReadingRow(tr("Sent"), ReadingUnit.bytes.format(sample.txBytes))
                } label: {
                    ReadingRow(sample.timestamp.formatted(format.month().day().hour().minute().second()),
                               ReadingUnit.bytes.format(sample.totalBytes))
                }
            }
        } header: { Text(tr("Cumulative readings")) }
          footer: { Text(tr("Totals come from the Hub. Each row already includes earlier traffic in this period.")) }
    }
}

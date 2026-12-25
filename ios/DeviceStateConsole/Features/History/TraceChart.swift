import SwiftUI

/// History, live metrics and dashboard cards use the same rendering and
/// selection rules. A nil cursor follows the latest observation.
struct TraceChart: View {
    let data: ChartPresentation
    let thresholds: Threshold?
    @Binding var cursor: Date?
    var compact = false
    @State private var preview: Date?
    @Environment(\.dynamicTypeSize) private var textSize

    init(data: ChartPresentation, thresholds: Threshold?, cursor: Binding<Date?>, compact: Bool = false) {
        self.data = data
        self.thresholds = thresholds
        self._cursor = cursor
        self.compact = compact
    }

    private var plotHeight: CGFloat {
        LoadingPresentation.chartHeight(compact: compact, accessibility: textSize.isAccessibilitySize)
    }

    var body: some View {
        if data.timeline.isEmpty {
            Label(tr("No observations in this range"), systemImage: "chart.xyaxis.line")
                .font(.callout)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, minHeight: plotHeight)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                MetricPlot(data: data, thresholds: thresholds, cursor: $cursor, preview: $preview)
                    .frame(height: plotHeight)
                    .focusable()
                    .onKeyPress(keys: [.leftArrow, .rightArrow], phases: [.down, .repeat]) { event in
                        guard event.modifiers.contains(.option) else { return .ignored }
                        step(event.key == .leftArrow ? -1 : 1)
                        return .handled
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(tr("Reported history"))
                    .accessibilityIdentifier("chart.plot")
                    .accessibilityValue(accessibleReading)
                    .accessibilityHint(tr("Move between samples"))
                    .accessibilityAdjustableAction { action in
                        switch action {
                        case .increment: step(1)
                        case .decrement: step(-1)
                        @unknown default: break
                        }
                    }
                controls
                ForEach(data.traces.indices, id: \.self) { index in
                    legend(data.traces[index], index: index)
                }
                if let thresholds {
                    Text(tr("Warning") + " " + data.unit.format(Double(thresholds.warning)) + " · " +
                         tr("Critical") + " " + data.unit.format(Double(thresholds.critical)))
                        .font(.caption).foregroundStyle(.secondary)
                }
                if !compact {
                    ChartSamples(data: data, cursor: $cursor)
                }
            }
            .buttonStyle(.borderless)
        }
    }

    private var time: Date {
        preview ?? cursor ?? data.timeline.last ?? data.timeRange.upperBound
    }

    private func value(_ trace: Trace) -> String {
        trace.nearest(to: time).map { data.unit.format($0.value) } ?? tr("No sample")
    }

    private var accessibleReading: String {
        let labels = data.traces.map { $0.name + " " + value($0) }
        return ([time.formatted(date: .abbreviated, time: .standard)] + labels).joined(separator: ", ")
    }

    private func step(_ direction: Int) {
        preview = nil
        cursor = data.step(from: cursor, direction: direction)
    }

    private var controls: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 4) {
                arrows
                Spacer(minLength: 0)
                timestamp.fixedSize()
                Spacer(minLength: 0)
                latest
            }
            VStack(alignment: .leading, spacing: 0) {
                timestamp
                HStack {
                    arrows
                    Spacer()
                    latest
                }
            }
        }
    }

    private var timestamp: some View {
        Text(time, format: .dateTime.month().day().hour().minute().second())
            .font(.caption.monospacedDigit()).multilineTextAlignment(.center)
    }

    @ViewBuilder private var arrows: some View {
        Button { step(-1) } label: {
            Label(tr("Previous sample"), systemImage: "chevron.backward").labelStyle(.iconOnly)
                .frame(minWidth: 44, minHeight: 44)
        }
        .disabled(time <= data.timeRange.lowerBound || time <= (data.timeline.first ?? time))
        Button { step(1) } label: {
            Label(tr("Next sample"), systemImage: "chevron.forward").labelStyle(.iconOnly)
                .frame(minWidth: 44, minHeight: 44)
        }
        .disabled(time >= data.timeRange.upperBound || time >= (data.timeline.last ?? time))
    }

    private var latest: some View {
        Button(tr("Latest")) { preview = nil; cursor = nil }
            .font(.subheadline.weight(.medium))
            .frame(minWidth: 44, minHeight: 44)
            .disabled(cursor == nil && preview == nil)
            .accessibilityLabel(tr("Follow latest"))
            .accessibilityIdentifier("chart.latest")
    }

    private func legend(_ trace: Trace, index: Int) -> some View {
        let style = trace.colorIndex ?? index
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Image(systemName: chartSymbol(style)).foregroundStyle(BrandColors.series(style))
                    .accessibilityHidden(true)
                ReadingRow(trace.name, value(trace))
            }
            .font(.subheadline.weight(.medium))
            if !compact, !trace.samples.isEmpty {
                let items = [(tr("Latest"), trace.samples.last?.value), (tr("Sample mean"), trace.sampleMean),
                             (tr("Min"), trace.minimum), (tr("Max"), trace.maximum)]
                Text(items.map { $0.0 + " " + data.unit.format($0.1) }.joined(separator: " · "))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct ChartSamples: View {
    let data: ChartPresentation
    @Binding var cursor: Date?
    @State private var expanded = false
    @State private var count = 40

    var body: some View {
        DisclosureGroup(tr("Reading list"), isExpanded: $expanded) {
            if expanded {
                ForEach(data.traces) { trace in
                    Text(trace.name).font(.headline)
                    let start = max(trace.samples.count - count, 0)
                    ForEach((start..<trace.samples.count).reversed(), id: \.self) { index in
                        let point = trace.samples[index]
                        Button { cursor = point.timestamp } label: {
                            ReadingRow(point.timestamp.formatted(date: .abbreviated, time: .standard),
                                       data.unit.format(point.value))
                                .frame(minHeight: 44)
                        }
                        if index > 0 && point.timestamp.timeIntervalSince(trace.samples[index - 1].timestamp) >= 2 * trace.interval {
                            Label(tr("Gap in reporting"), systemImage: "ellipsis")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                if data.traces.contains(where: { $0.samples.count > count }) {
                    Button(tr("More samples")) { count += 40 }
                }
            }
        }
    }
}

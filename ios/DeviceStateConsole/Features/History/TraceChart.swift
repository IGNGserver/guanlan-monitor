import Charts
import SwiftUI

struct TraceChart: View {
    let traces: [Trace]
    let unit: ReadingUnit
    let thresholds: Threshold?
    @Binding var cursor: Date?
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.accessibilityDifferentiateWithoutColor) private var distinguish
    @Environment(\.colorSchemeContrast) private var contrast

    private var instants: [Date] {
        Set(traces.flatMap { $0.runs.flatMap { $0.points.map(\.timestamp) } }).sorted()
    }

    private var lineWidth: CGFloat { contrast == .increased ? 3 : 2 }

    var body: some View {
        let timeline = instants
        if timeline.isEmpty {
            Label(tr("No observations in this range"), systemImage: "chart.xyaxis.line")
                .foregroundStyle(.secondary)
        } else {
            let index = selectedIndex(timeline)
            let date = timeline[index]
            chart(selected: cursor == nil ? nil : date)
                .frame(height: textSize.isAccessibilitySize ? 300 : 212)
                .chartXSelection(value: $cursor)
                .chartYAxis {
                    AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { tick in
                        AxisGridLine()
                        AxisValueLabel {
                            if let value = tick.as(Double.self) { Text(unit.format(value)) }
                        }
                    }
                }
                .chartLegend(.hidden)
                .accessibilityLabel(tr("Reported history"))
            controls(timeline, index: index)
            ForEach(traces.indices, id: \.self) { i in
                let trace = traces[i]
                let selected = trace.runs.lazy.flatMap(\.points).first { $0.timestamp == date }
                VStack(alignment: .leading, spacing: 6) {
                    ReadingRow(trace.name, selected.map { unit.format($0.value) } ?? tr("No sample"))
                    HStack(alignment: .firstTextBaseline) {
                        Image(systemName: symbol(i)).foregroundStyle(color(i))
                        Text(tr("Min") + " " + unit.format(trace.minimum) + " · " +
                             tr("Max") + " " + unit.format(trace.maximum))
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            if let thresholds {
                Text(tr("Warning") + " " + unit.format(Double(thresholds.warning)) + " · " +
                     tr("Critical") + " " + unit.format(Double(thresholds.critical)))
                    .font(.footnote)
            }
            DisclosureGroup(tr("Reading list")) {
                ForEach(traces) { trace in
                    Text(trace.name).font(.headline)
                    ForEach(trace.runs) { run in
                        if run.id > 0 { Label(tr("Gap in reporting"), systemImage: "ellipsis") }
                        ForEach(run.points.reversed(), id: \.timestamp) { point in
                            Button {
                                cursor = point.timestamp
                            } label: {
                                ReadingRow(point.timestamp.formatted(date: .abbreviated, time: .standard),
                                           unit.format(point.value))
                            }
                        }
                    }
                }
            }
        }
    }

    private func selectedIndex(_ timeline: [Date]) -> Int {
        guard let cursor else { return timeline.count - 1 }
        return timeline.indices.min {
            abs(timeline[$0].timeIntervalSince(cursor)) < abs(timeline[$1].timeIntervalSince(cursor))
        } ?? 0
    }

    private func color(_ index: Int) -> Color { BrandColors.series(index) }
    private func symbol(_ index: Int) -> String { ["circle.fill", "square.fill", "triangle.fill"][index % 3] }

    private func chart(selected: Date?) -> some View {
        Chart {
            ForEach(traces.indices, id: \.self) { index in
                let trace = traces[index]
                ForEach(trace.runs) { run in
                    ForEach(run.points, id: \.timestamp) { point in
                        if run.points.count == 1 {
                            PointMark(x: .value(tr("Time"), point.timestamp), y: .value(trace.name, point.value))
                                .foregroundStyle(color(index))
                        } else {
                            LineMark(x: .value(tr("Time"), point.timestamp), y: .value(trace.name, point.value),
                                     series: .value(tr("Segment"), "\(index)-\(run.id)"))
                                .foregroundStyle(color(index))
                                .lineStyle(StrokeStyle(lineWidth: lineWidth, dash: pattern(index)))
                        }
                    }
                }
            }
            if let thresholds {
                RuleMark(y: .value(tr("Warning"), Double(thresholds.warning)))
                    .foregroundStyle(BrandColors.warning)
                    .lineStyle(StrokeStyle(dash: [5, 4]))
                    .annotation(position: .bottom, alignment: .leading) { Text(tr("Warning")).font(.caption2) }
                RuleMark(y: .value(tr("Critical"), Double(thresholds.critical)))
                    .foregroundStyle(BrandColors.critical)
                    .lineStyle(StrokeStyle(dash: [2, 3]))
                    .annotation(position: .top, alignment: .trailing) { Text(tr("Critical")).font(.caption2) }
            }
            if let selected {
                RuleMark(x: .value(tr("Time"), selected)).foregroundStyle(BrandColors.crosshair)
            }
        }
    }

    private func pattern(_ index: Int) -> [CGFloat] {
        guard distinguish || traces.count > 1 else { return [] }
        return [[], [8, 3], [3, 3]][index % 3]
    }

    private func controls(_ dates: [Date], index: Int) -> some View {
        HStack {
            Button { cursor = dates[max(index - 1, 0)] } label: {
                Label(tr("Previous sample"), systemImage: "chevron.backward").labelStyle(.iconOnly)
                    .frame(minWidth: 44, minHeight: 44)
            }
            .disabled(index == 0)
            .keyboardShortcut(.leftArrow, modifiers: .option)
            Spacer()
            Text(dates[index], format: .dateTime.month().day().hour().minute().second())
                .font(.subheadline).monospacedDigit().multilineTextAlignment(.center)
            Spacer()
            Button { cursor = index + 1 < dates.count - 1 ? dates[index + 1] : nil } label: {
                Label(tr("Next sample"), systemImage: "chevron.forward").labelStyle(.iconOnly)
                    .frame(minWidth: 44, minHeight: 44)
            }
            .disabled(index == dates.count - 1)
            .keyboardShortcut(.rightArrow, modifiers: .option)
        }
        .buttonStyle(.borderless)
    }
}

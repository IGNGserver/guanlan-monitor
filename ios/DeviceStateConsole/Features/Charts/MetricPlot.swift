import Charts
import SwiftUI

/// The static line/area layer does not observe the cursor. Only the overlay and
/// the readout need to redraw as a finger moves across a prepared timeline.
struct MetricPlot: View {
    let data: ChartPresentation
    let thresholds: Threshold?
    @Binding var cursor: Date?
    @Binding var preview: Date?
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.accessibilityDifferentiateWithoutColor) private var distinguish
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        Chart {
            TraceMarks(data: data, lineWidth: contrast == .increased ? 3 : (data.traces.count > 1 ? 2.1 : 2.5),
                       differentiate: distinguish)
            if let thresholds {
                if data.valueRange.contains(Double(thresholds.warning)) {
                    RuleMark(y: .value(tr("Warning"), Double(thresholds.warning)))
                        .foregroundStyle(BrandColors.warning)
                        .lineStyle(StrokeStyle(lineWidth: 1.25, dash: [5, 4]))
                }
                if data.valueRange.contains(Double(thresholds.critical)) {
                    RuleMark(y: .value(tr("Critical"), Double(thresholds.critical)))
                        .foregroundStyle(BrandColors.critical)
                        .lineStyle(StrokeStyle(lineWidth: 1.25, dash: [2, 3]))
                }
            }
        }
        .chartLegend(.hidden)
        .chartXScale(domain: data.timeRange)
        .chartYScale(domain: data.valueRange)
        .chartXAxis {
            AxisMarks(values: timeTicks) { tick in
                AxisValueLabel(anchor: .top, collisionResolution: .greedy) {
                    if let date = tick.as(Date.self) {
                        Text(date, format: dateFormat)
                            .font(.caption2.monospacedDigit())
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { tick in
                AxisGridLine().foregroundStyle(BrandColors.hairline)
                AxisValueLabel {
                    if let value = tick.as(Double.self) {
                        Text(data.unit.format(value)).font(.caption2.monospacedDigit())
                    }
                }
            }
        }
        .chartOverlay { proxy in
            GeometryReader { geometry in
                if let plot = proxy.plotFrame {
                    let bounds = geometry[plot]
                    ChartPointer(data: data, proxy: proxy, size: bounds.size, cursor: $cursor, preview: $preview)
                        .frame(width: max(0, bounds.width), height: max(0, bounds.height))
                        .position(x: bounds.midX, y: bounds.midY)
                }
            }
        }
    }

    // Automatic tick counts are hints. In a narrow dashboard two labels may
    // collide at a panel edge, so keep a half-step inset at both ends.
    private var timeTicks: [Date] {
        let start = data.timeRange.lowerBound
        let span = data.timeRange.upperBound.timeIntervalSince(start)
        let count = textSize.isAccessibilitySize || span > 86_400 ? 2 : 3
        return (0..<count).map { start.addingTimeInterval(span * (Double($0) + 0.5) / Double(count)) }
    }

    private var dateFormat: Date.FormatStyle {
        let span = data.timeRange.upperBound.timeIntervalSince(data.timeRange.lowerBound)
        if span <= 300 { return .dateTime.hour().minute().second() }
        if span <= 86400 { return .dateTime.hour().minute() }
        if span <= 604800 { return .dateTime.day().hour() }
        if span > 90 * 86400 { return .dateTime.year().month() }
        return .dateTime.month().day()
    }
}

struct MetricSparkline: View {
    let trace: Trace
    var colorIndex = 0

    var body: some View {
        let data = ChartPresentation(traces: [trace], unit: .count)
        Chart {
            TraceMarks(data: data, lineWidth: 1.8, differentiate: false, defaultColor: colorIndex)
        }
        .chartXAxis(.hidden)
        .chartYAxis(.hidden)
        .chartLegend(.hidden)
        .chartXScale(domain: data.timeRange)
        .chartYScale(domain: data.valueRange)
        .accessibilityLabel(trace.name)
    }
}

private struct TraceMarks: ChartContent {
    let data: ChartPresentation
    let lineWidth: CGFloat
    let differentiate: Bool
    var defaultColor = 0

    var body: some ChartContent {
        ForEach(data.traces.indices, id: \.self) { index in
            let trace = data.traces[index]
            let style = trace.colorIndex ?? (index + defaultColor)
            let color = BrandColors.series(style)
            ForEach(trace.runs) { run in
                let segment = "\(index)-\(run.id)"
                ForEach(run.points, id: \.timestamp) { point in
                    let x = PlottableValue.value(tr("Time"), point.timestamp)
                    let y = PlottableValue.value(trace.name, point.value)
                    if run.points.count == 1 {
                        PointMark(x: x, y: y)
                            .foregroundStyle(color)
                            .symbolSize(32)
                    } else {
                        if index == 0 {
                            AreaMark(x: x, yStart: .value(tr("Min"), data.valueRange.lowerBound),
                                     yEnd: y, series: .value(tr("Segment"), segment))
                                .interpolationMethod(.linear)
                                .foregroundStyle(LinearGradient(
                                    colors: [color.opacity(data.traces.count == 1 ? 0.22 : 0.12), color.opacity(0)],
                                    startPoint: .top, endPoint: .bottom
                                ))
                        }
                        LineMark(x: x, y: y, series: .value(tr("Segment"), segment))
                            .foregroundStyle(color)
                            .interpolationMethod(.linear)
                            .lineStyle(StrokeStyle(lineWidth: lineWidth, lineCap: .round, lineJoin: .round,
                                                   dash: differentiate || data.traces.count > 1 ? chartDash(style) : []))
                    }
                }
            }
        }
    }
}

func chartDash(_ index: Int) -> [CGFloat] {
    [[], [9, 4], [2, 4], [8, 3, 2, 3], [13, 3], [3, 3, 3, 7]][index % 6]
}

func chartSymbol(_ index: Int) -> String {
    ["circle.fill", "square.fill", "triangle.fill", "diamond.fill", "pentagon.fill", "hexagon.fill"][index % 6]
}

private struct ChartPointer: View {
    let data: ChartPresentation
    let proxy: ChartProxy
    let size: CGSize
    @Binding var cursor: Date?
    @Binding var preview: Date?
    @Environment(\.dynamicTypeSize) private var textSize
    @GestureState private var horizontal: Bool?

    var body: some View {
        ZStack {
            Color.clear
            if let date = preview ?? cursor, data.timeRange.contains(date),
               let x = proxy.position(forX: date) {
                Rectangle().fill(BrandColors.crosshair)
                    .frame(width: 1.25, height: max(0, size.height))
                    .position(x: x, y: size.height / 2)
                ForEach(data.traces.indices, id: \.self) { index in
                    let trace = data.traces[index]
                    if let point = trace.nearest(to: date), let y = proxy.position(forY: point.value),
                       let sampleX = proxy.position(forX: point.timestamp) {
                        let style = trace.colorIndex ?? index
                        Image(systemName: chartSymbol(style)).font(.system(size: 9))
                            .foregroundStyle(BrandColors.series(style))
                            .padding(2)
                            .background(BrandColors.group, in: Circle())
                            .position(x: sampleX, y: y)
                    }
                }
                if size.width >= 100 && !textSize.isAccessibilitySize {
                    tooltip(at: date)
                        .frame(maxWidth: min(185, size.width - 8), alignment: .leading)
                        .frame(maxWidth: .infinity, maxHeight: .infinity,
                               alignment: x > size.width / 2 ? .topLeading : .topTrailing)
                        .padding(4)
                        .allowsHitTesting(false)
                }
            }
        }
        .accessibilityHidden(true)
        .contentShape(Rectangle())
        .onTapGesture(coordinateSpace: .local) { location in select(location.x) }
        .simultaneousGesture(
            // Give the enclosing List first chance to recognize vertical
            // scrolling. A chart scrub only takes over after a horizontal drag.
            DragGesture(minimumDistance: 24)
                .updating($horizontal) { value, horizontal, _ in
                    if horizontal == nil { horizontal = abs(value.translation.width) > abs(value.translation.height) }
                }
                .onChanged { value in
                    if horizontal == true { select(value.location.x) }
                }
        )
        .onContinuousHover { phase in
            switch phase {
            case .active(let location): preview = time(at: location.x)
            case .ended: preview = nil
            }
        }
    }

    private func time(at x: CGFloat) -> Date? {
        guard size.width > 0, let raw = proxy.value(atX: min(size.width, max(0, x)), as: Date.self) else { return nil }
        if let index = data.timeline.nearestIndex(to: raw),
           let sampleX = proxy.position(forX: data.timeline[index]), abs(sampleX - x) < 4 {
            return data.timeline[index]
        }
        return data.selection(at: raw)
    }

    private func select(_ x: CGFloat) {
        guard let time = time(at: x) else { return }
        preview = nil
        if cursor != time { cursor = time }
    }

    private func tooltip(at date: Date) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(date, format: .dateTime.hour().minute().second()).bold()
            if textSize <= .xLarge {
                ForEach(data.traces.indices, id: \.self) { index in
                    let trace = data.traces[index]
                    let style = trace.colorIndex ?? index
                    HStack(spacing: 4) {
                        Image(systemName: chartSymbol(style)).foregroundStyle(BrandColors.series(style))
                        Text(trace.name).lineLimit(1)
                        Spacer(minLength: 0)
                        Text(trace.nearest(to: date).map { data.unit.format($0.value) } ?? "—")
                            .lineLimit(1).layoutPriority(1)
                    }
                }
            }
        }
        .font(.caption2.monospacedDigit())
        .padding(8)
        .background(BrandColors.group, in: RoundedRectangle(cornerRadius: DesignMetrics.insetRadius))
        .overlay { RoundedRectangle(cornerRadius: DesignMetrics.insetRadius).stroke(BrandColors.hairline) }
    }
}

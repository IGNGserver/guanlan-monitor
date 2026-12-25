import Foundation

/// Prepared off the main actor and reused throughout a drag. The full timeline
/// is independent of the number of points the panel can afford to draw.
struct ChartPresentation: Sendable {
    let traces: [Trace]
    let unit: ReadingUnit
    let timeline: [Date]
    let timeRange: ClosedRange<Date>
    let valueRange: ClosedRange<Double>

    init(traces: [Trace], unit: ReadingUnit, range: ClosedRange<Date>? = nil) {
        self.traces = traces
        self.unit = unit
        let times = Set(traces.flatMap(\.instants)).sorted()
        timeline = times
        if let range, range.upperBound > range.lowerBound {
            timeRange = range
        } else if let first = times.first, let last = times.last, first < last {
            timeRange = first...last
        } else {
            let time = times.first ?? Date(timeIntervalSinceReferenceDate: 0)
            timeRange = time.addingTimeInterval(-1)...time.addingTimeInterval(1)
        }
        let low = traces.compactMap(\.minimum).min() ?? 0
        let high = traces.compactMap(\.maximum).max() ?? 0
        if unit == .percent {
            valueRange = 0...100
        } else {
            let bottom = min(0, low)
            let top = max(0, high)
            let padding = max((top - bottom) * 0.06, 1)
            valueRange = bottom...((top + padding).isFinite ? top + padding : top)
        }
    }

    /// Snap touches to recorded times. In a real gap keep the empty time under
    /// the pointer so a distant sample cannot masquerade as a current value.
    func selection(at time: Date) -> Date? {
        guard let position = timeline.nearestIndex(to: time) else { return nil }
        if traces.contains(where: { $0.nearest(to: time) != nil }) { return timeline[position] }
        return time
    }

    func step(from cursor: Date?, direction: Int) -> Date? {
        guard let end = timeline.last else { return nil }
        let time = cursor ?? end
        let position = timeline.insertionIndex(of: time)
        if direction < 0 {
            return position > 0 ? timeline[position - 1] : timeline.first
        }
        let next = position < timeline.count && timeline[position] == time ? position + 1 : position
        return next < timeline.count ? timeline[next] : end
    }
}

/// A request with a corrected bucket is different even if the end time, metric
/// and sources are unchanged. Never key preparation by the selected cursor.
struct ChartRequest: Hashable, Sendable {
    let session: UUID?
    let device: DeviceKey
    let revision: UUID
    let window: HistoryWindow
    let resource: Resource?
    let metric: String
    let sources: [String]
    let budget: Int

    /// A refresh can retain the previous graph while the next revision is
    /// being prepared. Changes of identity must blank it immediately.
    func sameQuery(as other: Self) -> Bool {
        session == other.session && device == other.device && window == other.window &&
            resource == other.resource && metric == other.metric && sources == other.sources && budget == other.budget
    }
}

extension MetricsResponse {
    func historyChart(choice: MetricChoice, sources: [MetricChoice.Source], budget: Int) -> ChartPresentation {
        let range = rangeStart...rangeEnd
        let bucket = HistoryWindow(wire: window)?.bucketSeconds
        let series = sources.enumerated().map { index, source in
            let points = choice.unit == .percent ? source.samples.filter { (0...100).contains($0.value) } : source.samples
            return Trace(id: source.id, name: source.instance == nil ? tr(source.name) : source.name,
                         points: points, budget: budget, bucket: bucket,
                         sampling: choice.key.hasPrefix("network") ? nil : sampling,
                         range: range, colorIndex: sources.count == 1 ? choice.colorIndex : index)
        }
        return ChartPresentation(traces: series, unit: choice.unit, range: range)
    }
}

extension MetricChoice {
    var colorIndex: Int {
        switch key {
        case "memoryUsage", "gpuUsage": 1
        case "networkTxRate", "diskWrite", "gpuMemory": 2
        case "swapUsage", "cpuTemperature", "temperatureSources": 3
        case "gpuTemperature": 4
        default: 0
        }
    }
}

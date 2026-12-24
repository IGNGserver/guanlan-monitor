import Foundation

enum HistoryWindow: String, CaseIterable, Sendable {
    case minute = "1m", fiveMinutes = "5m", quarterHour = "15m", hour = "1h", sixHours = "6h"
    case day = "24h", week = "7d", month = "30d", quarter = "90d", year = "1y"

    init?(wire: String) {
        let aliases = ["1d": "24h", "1w": "7d", "1mo": "30d"]
        self.init(rawValue: aliases[wire] ?? wire)
    }

    var pollSeconds: Int? {
        switch self {
        case .minute, .fiveMinutes: 15
        case .quarterHour, .hour, .sixHours, .day: 60
        default: nil
        }
    }
}

/// UTC+8 is part of the Hub's traffic protocol even when the phone is roaming.
struct TrafficQuery: Hashable, Sendable {
    static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 8 * 3600)!
        calendar.firstWeekday = 2
        calendar.minimumDaysInFirstWeek = 4
        return calendar
    }()

    var mode: TrafficCalendarMode
    var anchor: Date
    var selectedStart: Date?

    init(mode: TrafficCalendarMode = .day, anchor: Date = .now, selectedStart: Date? = nil) {
        self.mode = mode
        self.anchor = Self.calendar.startOfDay(for: anchor)
        self.selectedStart = selectedStart
    }

    func page(_ direction: Int) -> Self {
        let unit: Calendar.Component = mode == .month ? .year : .month
        let first = Self.calendar.dateInterval(of: unit, for: anchor)?.start ?? anchor
        let next = Self.calendar.date(byAdding: unit, value: direction, to: first) ?? first
        return Self(mode: mode, anchor: next)
    }
}

enum ReadingUnit: String, Sendable {
    case percent, bytes, rate, celsius, megahertz, rpm, count
}

extension HistoryWindow {
    var bucketSeconds: TimeInterval? {
        switch self {
        case .minute, .fiveMinutes: nil
        case .quarterHour, .hour, .sixHours, .day: 60
        case .week, .month, .quarter, .year: 3600
        }
    }
}

/// Binary lookup shared by the chart's time axis and its per-series indexes.
/// Equal distances resolve to the earlier sample on both platforms.
extension Array where Element == Date {
    func insertionIndex(of time: Date) -> Int {
        var low = 0, high = count
        while low < high {
            let middle = low + (high - low) / 2
            if self[middle] < time { low = middle + 1 } else { high = middle }
        }
        return low
    }

    func nearestIndex(to time: Date) -> Int? {
        guard !isEmpty else { return nil }
        let next = insertionIndex(of: time)
        if next == 0 { return 0 }
        if next == count { return count - 1 }
        return time.timeIntervalSince(self[next - 1]) <= self[next].timeIntervalSince(time) ? next - 1 : next
    }
}

/// Keep the source samples for inspection and statistics. Only the drawing
/// runs are thinned. A gap splits the line and its fill before any thinning.
struct Trace: Identifiable, Sendable {
    struct Run: Identifiable, Sendable {
        let id: Int
        let points: [SamplePoint]
    }
    let id: String
    let name: String
    let colorIndex: Int?
    let samples: [SamplePoint]
    let instants: [Date]
    let runs: [Run]
    let interval: TimeInterval
    let minimum: Double?
    let maximum: Double?
    let sampleMean: Double?

    init(id: String, name: String, points: [SamplePoint], budget: Int = 240,
         bucket: TimeInterval? = nil, sampling: SeriesSampling? = nil,
         range: ClosedRange<Date>? = nil, colorIndex: Int? = nil) {
        self.id = id
        self.name = name
        self.colorIndex = colorIndex
        var byTime = [Date: SamplePoint]()
        for point in points where point.timestamp.timeIntervalSinceReferenceDate.isFinite && point.value.isFinite {
            if let range, !range.contains(point.timestamp) { continue }
            byTime[point.timestamp] = point
        }
        let sorted = byTime.values.sorted { $0.timestamp < $1.timestamp }
        samples = sorted
        instants = sorted.map(\.timestamp)
        minimum = sorted.lazy.map(\.value).min()
        maximum = sorted.lazy.map(\.value).max()
        // The Hub can return an extrema projection, so the mean refers only to
        // the received samples. Divide first to avoid overflowing large sums.
        sampleMean = sorted.isEmpty ? nil : sorted.reduce(0) { $0 + $1.value / Double(sorted.count) }
        let gaps = zip(sorted, sorted.dropFirst()).map { $1.timestamp.timeIntervalSince($0.timestamp) }.sorted()
        let median = gaps.isEmpty ? 0 : gaps[(gaps.count - 1) / 2]
        if let bucket, bucket.isFinite, bucket > 0 {
            // A point budget is sent even for unthinned responses. Only use
            // observed spacing if the requested budget could compress this span.
            let span = (sorted.last?.timestamp.timeIntervalSince(sorted.first?.timestamp ?? .distantPast)) ?? 0
            if let sampling, sampling.method == "minmax-v1", sampling.targetPoints > 0,
               span > bucket * Double(sampling.targetPoints) {
                interval = max(bucket, median)
            } else {
                interval = bucket
            }
        } else {
            interval = median
        }
        var start = 0
        var segments: [Run] = []
        for index in sorted.indices {
            let next = index + 1
            if next == sorted.count || sorted[next].timestamp.timeIntervalSince(sorted[index].timestamp) >= interval * 2 {
                let size = max(4, (next - start) * min(max(budget, 4), sorted.count) / sorted.count)
                let values = Self.thin(Array(sorted[start..<next]), target: size)
                segments.append(Run(id: segments.count, points: values))
                start = next
            }
        }
        runs = segments
    }

    func nearest(to time: Date) -> SamplePoint? {
        guard let index = instants.nearestIndex(to: time),
              abs(instants[index].timeIntervalSince(time)) <= interval / 2 else { return nil }
        return samples[index]
    }

    private static func thin(_ points: [SamplePoint], target: Int) -> [SamplePoint] {
        guard points.count > target else { return points }
        let buckets = (target - 2) / 2
        var kept = [0]
        for i in 0..<buckets {
            let start = 1 + i * (points.count - 2) / buckets
            let end = 1 + (i + 1) * (points.count - 2) / buckets
            var low = start, high = start
            for j in start..<end {
                if points[j].value < points[low].value { low = j }
                if points[j].value > points[high].value { high = j }
            }
            kept.append(min(low, high))
            if high != low { kept.append(max(low, high)) }
        }
        kept.append(points.count - 1)
        return kept.map { points[$0] }
    }
}

enum MetricCondition: Equatable, Sendable {
    case direct, derived, stale, disabled, unavailable, notApplicable
}

extension MetricsResponse {
    func condition(_ metric: String, instance: String? = nil, block: Resource? = nil) -> MetricCondition {
        if let instance {
            if let block, let ids = enabledDeviceIds?[block.rawValue],
               !ids.contains(where: { $0.utf8.elementsEqual(instance.utf8) }) { return .disabled }
            if let keys = instanceMetricConfig?[instance], !keys.contains(metric) { return .disabled }
        }
        if let enabledMetrics, !enabledMetrics.contains(metric) { return .disabled }
        let quality = provenance?.metricQuality?[metric]?.state
        if quality == "not_applicable" { return .notApplicable }
        if quality == "unavailable" || latest.unavailableMetrics.contains(metric)
            || device.unavailableMetrics.contains(metric) { return .unavailable }
        if quality == "stale" { return .stale }
        if quality == "derived" { return .derived }
        return .direct
    }
}

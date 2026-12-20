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

/// Keep original sample times, replace mutable buckets by timestamp, and
/// identify gaps before display thinning. Each run gets its own LineMark.
struct Trace: Identifiable, Sendable {
    struct Run: Identifiable, Sendable {
        let id: Int
        let points: [SamplePoint]
    }
    let id: String
    let name: String
    let runs: [Run]
    let minimum: Double?
    let maximum: Double?

    init(id: String, name: String, points: [SamplePoint], budget: Int = 240) {
        self.id = id
        self.name = name
        var byTime = [Date: SamplePoint]()
        for point in points where point.value.isFinite { byTime[point.timestamp] = point }
        let sorted = byTime.values.sorted { $0.timestamp < $1.timestamp }
        minimum = sorted.map(\.value).min()
        maximum = sorted.map(\.value).max()
        let gaps = zip(sorted, sorted.dropFirst()).map { $1.timestamp.timeIntervalSince($0.timestamp) }.sorted()
        let cutoff = gaps.isEmpty ? .infinity : gaps[gaps.count / 2] * 3
        var start = 0
        var segments: [Run] = []
        for index in sorted.indices {
            let next = index + 1
            if next == sorted.count || sorted[next].timestamp.timeIntervalSince(sorted[index].timestamp) > cutoff {
                let size = max(4, (next - start) * budget / sorted.count)
                let values = Self.thin(Array(sorted[start..<next]), target: size)
                segments.append(Run(id: segments.count, points: values))
                start = next
            }
        }
        runs = segments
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

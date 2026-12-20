import Foundation

// Use the same decoder for every endpoint. Hub timestamps include milliseconds.
// Older agents may send whole seconds or more precise fractions instead.
enum HubJSON {
    private static let precise = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let whole = Date.ISO8601FormatStyle()

    static func timestamp(_ date: Date) -> String { precise.format(date) }

    static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let raw = try decoder.singleValueContainer().decode(String.self)
            guard let date = (try? precise.parse(raw)) ?? (try? whole.parse(raw)) else {
                throw HubError.invalidResponse
            }
            return date
        }
        do {
            return try decoder.decode(type, from: data)
        } catch {
            // Never propagate a raw server message, request URL or decoder context.
            throw HubError.invalidResponse
        }
    }
}

// Arrays introduced by newer agents may be absent. A present, malformed
// element must still fail decoding instead of silently erasing a whole series.
@propertyWrapper
struct HubList<Element: Decodable & Sendable>: Decodable, Sendable {
    var wrappedValue: [Element]

    init(wrappedValue: [Element] = []) { self.wrappedValue = wrappedValue }

    init(from decoder: Decoder) throws {
        wrappedValue = try [Element](from: decoder)
    }
}

extension HubList: Equatable where Element: Equatable {}
extension HubList: Hashable where Element: Hashable {}
extension HubList: Encodable where Element: Encodable {
    func encode(to encoder: Encoder) throws { try wrappedValue.encode(to: encoder) }
}

extension KeyedDecodingContainer {
    func decode<T>(_ type: HubList<T>.Type, forKey key: Key) throws -> HubList<T> {
        try decodeIfPresent(type, forKey: key) ?? HubList<T>()
    }
}

struct DeviceSummary: Codable, Hashable, Identifiable, Sendable {
    var id: String { deviceId }
    let deviceId: String
    let hostname: String
    var os: String = "unknown"
    var agentVersion: String?
    var agentChannel: String?
    let status: String
    var lastSeenAt: Date?
    var cpuUsagePercent: Double?
    var gpuUsagePercent: Double?
    var gpuMemoryUsagePercent: Double?
    var memoryUsagePercent: Double?
    var memoryUsedBytes: Double?
    var memoryTotalBytes: Double?
    var diskUsagePercent: Double?
    var diskUsedBytes: Double?
    var diskTotalBytes: Double?
    var sortOrder: Int?
    var group: String?
    @HubList var unavailableMetrics: [String] = []

    // Additional fields on /devices/{id} and metrics.device.
    var platform: String?
    var arch: String?
    var cpuModel: String?
}

struct Inventory: Equatable, Sendable {
    let devices: [DeviceSummary]
    let checkedAt: Date
    let notModified: Bool
}

struct SystemVersionInfo: Decodable, Sendable {
    let version: String
    let channel: String
    let repository: String
}

struct SamplePoint: Decodable, Hashable, Sendable {
    let timestamp: Date
    let value: Double
}

struct SeriesSampling: Decodable, Sendable {
    let method: String
    let targetPoints: Int
}

struct OverviewMetricsResponse: Decodable, Sendable {
    let window: String
    let sampling: SeriesSampling?
    let instances: [OverviewInstanceSeries]
}

struct OverviewInstanceSeries: Decodable, Identifiable, Sendable {
    var id: String { deviceId }
    let deviceId: String
    let hostname: String
    @HubList var cpuUsagePercent: [SamplePoint]
    @HubList var memoryUsedBytes: [SamplePoint]
    @HubList var diskUsedBytes: [SamplePoint]
    @HubList var networkRxBytesPerSec: [SamplePoint]
    @HubList var networkTxBytesPerSec: [SamplePoint]
    @HubList var unavailableMetrics: [String]
}

enum TrafficCalendarMode: String, Codable, CaseIterable, Sendable {
    case day, week, month
}

struct TrafficCalendarResponse: Decodable, Sendable {
    let mode: TrafficCalendarMode
    let anchor: Date
    let title: String
    let rangeStart: Date
    let rangeEnd: Date
    let cells: [TrafficCalendarCell]
    let records: [TrafficRangeRecord]
    let totalRxBytes: Double
    let totalTxBytes: Double
}

struct TrafficCalendarCell: Decodable, Identifiable, Hashable, Sendable {
    var id: String { key }
    let key: String
    let label: String
    let rangeStart: Date
    let rangeEnd: Date
    let totalRxBytes: Double
    let totalTxBytes: Double
    let isSelected: Bool
    let isCurrentPeriod: Bool
    let isInPrimaryScope: Bool
}

struct TrafficRangeRecord: Decodable, Hashable, Sendable {
    let timestamp: Date
    let rxBytes: Double
    let txBytes: Double
    let totalBytes: Double
}

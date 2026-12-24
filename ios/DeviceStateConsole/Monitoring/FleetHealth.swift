import Foundation

/// Hub identifiers are opaque. Swift String equality would merge canonically
/// equivalent Unicode sequences, which the Hub can store as separate IDs.
struct DeviceKey: Hashable, Codable, Sendable {
    let rawValue: String

    init(_ id: String) { rawValue = id }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.rawValue.utf8.elementsEqual(rhs.rawValue.utf8)
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(Data(rawValue.utf8))
    }
}

enum Resource: String, Hashable, CaseIterable, Sendable {
    case cpu, memory, disk, storage, network, gpu, temperature, fan, system
    static let monitored: [Self] = [.cpu, .memory, .disk, .gpu]

    var standardRule: Threshold? {
        switch self {
        case .cpu: Threshold(warning: 90, critical: 98)
        case .memory: Threshold(warning: 90, critical: 97)
        case .disk: Threshold(warning: 85, critical: 95)
        case .gpu: Threshold(warning: 90, critical: 99)
        default: nil
        }
    }
}

struct Threshold: Codable, Equatable, Sendable {
    var warning: Int
    var critical: Int

    var isValid: Bool { warning >= 1 && warning < critical && critical <= 100 }
}

struct Thresholds: Equatable, Codable, Sendable {
    private var overrides = [String: Threshold]()

    subscript(_ resource: Resource) -> Threshold? {
        get {
            guard let rule = overrides[resource.rawValue], rule.isValid else {
                return resource.standardRule
            }
            return rule
        }
        set {
            guard resource.standardRule != nil else { return }
            overrides[resource.rawValue] = newValue
        }
    }
}

extension DeviceSummary {
    var key: DeviceKey { DeviceKey(deviceId) }
    var displayName: String { hostname.isEmpty ? deviceId : hostname }
    var state: WidgetStatus { WidgetStatus(rawValue: status) ?? .unknown }

    func percentage(_ metric: Resource) -> Double? {
        guard !unavailableMetrics.contains(metric.rawValue + "Usage") else { return nil }
        let reading: Double? = switch metric {
        case .cpu: cpuUsagePercent
        case .memory: memoryUsagePercent
        case .disk: diskUsagePercent
        case .gpu: gpuUsagePercent
        default: nil
        }
        guard let reading, reading.isFinite, (0...100).contains(reading) else { return nil }
        return reading
    }

    func hasRecentReport(at now: Date) -> Bool {
        guard let lastSeenAt else { return false }
        return (0..<300).contains(now.timeIntervalSince(lastSeenAt))
    }
}

struct HealthIssue: Identifiable, Equatable, Sendable {
    /// An absent resource opens the device summary (offline or interrupted).
    let resource: Resource?
    let severity: WidgetSeverity
    let value: Double?
    let threshold: Int?

    var detailID: String?
    var detailLabel: String?
    var id: String { detailID ?? resource?.rawValue ?? "offline" }
    var excess: Double { (value ?? 0) - Double(threshold ?? 0) }

    static func ranksBefore(_ a: Self, _ b: Self) -> Bool {
        if a.severity != b.severity { return a.severity == .critical }
        if (a.resource == nil) != (b.resource == nil) { return a.resource == nil }
        return a.excess > b.excess
    }

    static func evaluate(_ device: DeviceSummary, thresholds: Thresholds) -> [Self] {
        switch device.state {
        case .unknown: return []
        case .offline: return [Self(resource: nil, severity: .critical, value: nil, threshold: nil)]
        case .online:
            return Resource.monitored.compactMap { resource -> Self? in
                guard let value = device.percentage(resource),
                      let rule = thresholds[resource], value >= Double(rule.warning) else { return nil }
                let critical = value >= Double(rule.critical)
                return Self(resource: resource, severity: critical ? .critical : .warning,
                            value: value, threshold: critical ? rule.critical : rule.warning)
            }.sorted(by: ranksBefore)
        }
    }
}

struct Concern: Identifiable, Sendable {
    let device: DeviceSummary
    let leading: HealthIssue
    let issues: [HealthIssue]
    var id: DeviceKey { device.key }

    static func ranksBefore(_ a: Self, _ b: Self) -> Bool {
        if HealthIssue.ranksBefore(a.leading, b.leading) { return true }
        if HealthIssue.ranksBefore(b.leading, a.leading) { return false }
        return a.device.displayName.localizedStandardCompare(b.device.displayName) == .orderedAscending
    }
}

/// Derive the list, Attention queue, badge and widget counts from one reading.
/// The directory retains the order returned by the Hub.
struct FleetHealth: Sendable {
    let devices: [DeviceSummary]
    let online: Int
    let offline: Int
    let concerns: [Concern]
    let critical: Int
    let hasReadings: Bool
    private let lookup: [DeviceKey: DeviceSummary]
    private let issues: [DeviceKey: Concern]
    private let duplicateNames: Set<String>

    var unknown: Int { devices.count - online - offline }

    init(_ devices: [DeviceSummary] = [], thresholds: Thresholds = Thresholds()) {
        self.devices = devices
        lookup = Dictionary(devices.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
        duplicateNames = Set(Dictionary(grouping: devices, by: \.displayName).filter { $0.value.count > 1 }.keys)
        online = devices.filter { $0.state == .online }.count
        offline = devices.filter { $0.state == .offline }.count
        hasReadings = devices.contains { device in
            device.state == .online && Resource.monitored.contains { device.percentage($0) != nil }
        }
        concerns = devices.compactMap { device -> Concern? in
            let reasons = HealthIssue.evaluate(device, thresholds: thresholds)
            guard let leading = reasons.first else { return nil }
            return Concern(device: device, leading: leading, issues: reasons)
        }.sorted(by: Concern.ranksBefore)
        issues = Dictionary(concerns.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        critical = concerns.filter { $0.leading.severity == .critical }.count
    }

    subscript(_ key: DeviceKey) -> DeviceSummary? { lookup[key] }
    func concern(_ key: DeviceKey) -> Concern? { issues[key] }

    func name(of device: DeviceSummary) -> String {
        duplicateNames.contains(device.displayName) ? "\(device.displayName) · \(device.deviceId)" : device.displayName
    }

    func projection(
        preferences: Preferences, checkedAt: Date, attemptedAt: Date?,
        state: WidgetRefreshState, now: Date
    ) -> WidgetProjection {
        let fleet = WidgetFleet(total: devices.count, online: online, offline: offline, unknown: unknown,
                                affected: concerns.count, critical: critical, warning: concerns.count - critical)
        let pins = preferences.pins.compactMap { pin -> WidgetPin? in
            guard preferences.visibility == .pins, let slot = pin.slot, let device = self[pin.key] else { return nil }
            let issue = concern(pin.key)?.leading
            func reading(_ resource: Resource) -> WidgetReading? {
                guard device.state == .online, device.hasRecentReport(at: now),
                      let date = device.lastSeenAt, let value = device.percentage(resource) else { return nil }
                return WidgetReading(value: value, observedAt: date)
            }
            return WidgetPin(
                reference: slot.reference, label: slot.number, status: device.state,
                reportedAt: device.lastSeenAt.flatMap { $0 <= now ? $0 : nil },
                reason: issue.flatMap { WidgetReason(rawValue: $0.id) }, severity: issue?.severity,
                readings: WidgetReadings(cpu: reading(.cpu), memory: reading(.memory),
                                         disk: reading(.disk), gpu: reading(.gpu))
            )
        }
        return WidgetProjection(checkedAt: checkedAt, lastAttemptAt: attemptedAt, refreshState: state,
                                fleet: fleet, pins: pins)
    }
}

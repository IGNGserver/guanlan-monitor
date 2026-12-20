import Foundation

enum WidgetKind: String, CaseIterable, Sendable {
    case fleet = "GuanlanFleet"
    case firstPin = "GuanlanFirstPin"
    case device = "GuanlanDevice"
}

enum WidgetVisibility: String, Codable, CaseIterable, Sendable { case off, summary, pins }
enum WidgetStatus: String, Codable, CaseIterable, Sendable { case online, offline, unknown }
enum WidgetSeverity: String, Codable, CaseIterable, Sendable { case critical, warning }
enum WidgetReason: String, Codable, CaseIterable, Sendable { case offline, cpu, memory, disk, gpu }
enum WidgetRefreshState: String, Codable, CaseIterable, Sendable { case ok, unreachable, deferred }

struct WidgetFleet: Codable, Equatable, Sendable {
    let total, online, offline, unknown, affected, critical, warning: Int

    var isValid: Bool {
        // Check an upper bound before adding untrusted integers.
        [total, online, offline, unknown, affected, critical, warning].allSatisfy { (0...1_000_000).contains($0) }
            && online + offline + unknown == total
            && critical + warning == affected
            && offline <= critical && affected <= online + offline
    }
}

struct WidgetReading: Codable, Equatable, Sendable {
    let value: Double
    let observedAt: Date

    func isCurrent(at date: Date) -> Bool {
        (0...100).contains(value) && (0..<WidgetSnapshot.readingLifetime).contains(date.timeIntervalSince(observedAt))
    }
}

struct WidgetReadings: Codable, Equatable, Sendable {
    let cpu, memory, disk, gpu: WidgetReading?

    init(cpu: WidgetReading? = nil, memory: WidgetReading? = nil, disk: WidgetReading? = nil, gpu: WidgetReading? = nil) {
        self.cpu = cpu
        self.memory = memory
        self.disk = disk
        self.gpu = gpu
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(cpu, forKey: .cpu)
        try fields.encode(memory, forKey: .memory)
        try fields.encode(disk, forKey: .disk)
        try fields.encode(gpu, forKey: .gpu)
    }

    subscript(panel: WidgetPanel) -> WidgetReading? {
        switch panel {
        case .cpu: cpu
        case .memory: memory
        case .disk: disk
        case .gpu: gpu
        case .summary, .traffic: nil
        }
    }

    func current(at date: Date) -> Self {
        func fresh(_ reading: WidgetReading?) -> WidgetReading? {
            reading?.isCurrent(at: date) == true ? reading : nil
        }
        return Self(cpu: fresh(cpu), memory: fresh(memory), disk: fresh(disk), gpu: fresh(gpu))
    }
}

struct WidgetPin: Codable, Equatable, Sendable {
    let reference: String
    /// Neutral slot number, stable across reorderings. No free-form text in a snapshot.
    let label: Int
    let status: WidgetStatus
    let reportedAt: Date?
    let reason: WidgetReason?
    let severity: WidgetSeverity?
    let readings: WidgetReadings

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(reference, forKey: .reference)
        try fields.encode(label, forKey: .label)
        try fields.encode(status, forKey: .status)
        try fields.encode(reportedAt, forKey: .reportedAt)
        try fields.encode(reason, forKey: .reason)
        try fields.encode(severity, forKey: .severity)
        try fields.encode(readings, forKey: .readings)
    }

    func hasFreshReport(at date: Date) -> Bool {
        guard let reportedAt else { return false }
        return (0..<WidgetSnapshot.readingLifetime).contains(date.timeIntervalSince(reportedAt))
    }

    func display(at date: Date, showValues: Bool) -> Self {
        let allow = showValues && status == .online && hasFreshReport(at: date)
        return Self(reference: reference, label: label, status: status, reportedAt: reportedAt,
                    reason: reason, severity: severity, readings: allow ? readings.current(at: date) : .init())
    }

    func isValid(at date: Date) -> Bool {
        guard WidgetRoute.validReference(reference), (1...8).contains(label),
              reportedAt.map({ $0 <= date }) ?? true,
              self == display(at: date, showValues: true) else { return false }
        switch status {
        case .offline: return reason == .offline && severity == .critical
        case .unknown: return reason == nil && severity == nil
        case .online: return reason != .offline && (reason == nil) == (severity == nil)
        }
    }
}

/// The complete App Group contract. Avoid adding arbitrary strings, identity or transport fields here.
struct WidgetSnapshot: Codable, Equatable, Sendable {
    static let byteLimit = 32 * 1024
    static let readingLifetime: TimeInterval = 5 * 60
    static let staleDelay: TimeInterval = 15 * 60
    static let hideDelay: TimeInterval = 60 * 60

    let version: Int
    let revision: Int
    let visibility: WidgetVisibility
    let checkedAt, publishedAt, staleAt, hideAt: Date
    let lastAttemptAt: Date?
    let refreshState: WidgetRefreshState
    let fleet: WidgetFleet
    let pins: [WidgetPin]
    /// Present only for an explicit, synthetic App Group test. Keeps sample counts clearly identified.
    let sample: Bool?

    var isValid: Bool {
        guard version == 1, (1..<Int.max).contains(revision),
              visibility != .off, visibility == .pins || pins.isEmpty,
              sample == nil || (sample == true && visibility == .summary),
              checkedAt <= publishedAt, lastAttemptAt.map({ $0 <= publishedAt }) ?? true,
              staleAt == checkedAt.addingTimeInterval(Self.staleDelay),
              hideAt == checkedAt.addingTimeInterval(Self.hideDelay),
              fleet.isValid, pins.count <= 8,
              Set(pins.map(\.label)).count == pins.count,
              Set(pins.map(\.reference)).count == pins.count,
              pins.allSatisfy({ $0.isValid(at: publishedAt) }) else { return false }

        return pins.filter { $0.status == .online }.count <= fleet.online
            && pins.filter { $0.status == .offline }.count <= fleet.offline
            && pins.filter { $0.status == .unknown }.count <= fleet.unknown
            && pins.filter { $0.severity == .critical }.count <= fleet.critical
            && pins.filter { $0.severity == .warning }.count <= fleet.warning
    }
}

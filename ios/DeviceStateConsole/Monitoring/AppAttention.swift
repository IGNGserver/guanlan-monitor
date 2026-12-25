import Foundation

/// A point-in-time application projection. Widget snapshots retain their own
/// per-device counts, offline severity and serialized reason identifiers.
struct AppAttention: Sendable {
    let byDevice: [DeviceKey: Concern]
    let concerns: [Concern]
    let affected: Set<DeviceKey>
    let count: Int
    let critical: Int

    init(_ fleet: FleetHealth = FleetHealth(), now: Date = .now,
         details: [DeviceKey: AttentionReading] = [:]) {
        var rows = [Concern]()
        for device in fleet.devices {
            var issues = fleet.concern(device.key)?.issues ?? []
            if device.state == .online {
                if let time = device.lastSeenAt, now.timeIntervalSince(time) > 180 {
                    issues.append(.notice("stale", nil, String(localized: "Reporting interrupted")))
                }
                if let usage = device.gpuMemoryUsagePercent, (95...100).contains(usage),
                   !device.unavailableMetrics.contains("gpuMemory") {
                    issues.append(.notice("vram", .gpu, tr("Video memory used") + " · " + ReadingUnit.percent.format(usage)))
                }
                if let reading = details[device.key], reading.isFresh(at: now) {
                    issues += reading.issues
                }
            }
            issues.sort(by: HealthIssue.ranksBefore)
            if let leading = issues.first {
                rows.append(Concern(device: device, leading: leading, issues: issues))
            }
        }
        concerns = rows.sorted(by: Concern.ranksBefore)
        byDevice = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let online = rows.filter { $0.device.state == .online }
        affected = Set(online.map(\.id))
        count = online.reduce(0) { $0 + $1.issues.count }
        critical = online.reduce(0) { $0 + $1.issues.filter { $0.severity == .critical }.count }
    }
}

extension HealthIssue {
    static func notice(_ code: String, _ resource: Resource?, _ label: String, critical: Bool = false) -> Self {
        Self(resource: resource, severity: critical ? .critical : .warning,
             value: nil, threshold: nil, detailID: code, detailLabel: label)
    }
}

struct AttentionReading: Sendable {
    let date: Date
    let issues: [HealthIssue]

    func isFresh(at now: Date) -> Bool { (0...180).contains(now.timeIntervalSince(date)) }

    static func limits(role: String, high: Double?, critical: Double?) -> (Double, Double) {
        let name = role.lowercased()
        let drive = ["disk", "ssd", "nvme", "storage", "drive"].contains(where: name.contains)
        let defaults: (Double, Double) = name.contains("gpu") ? (83, 90) : (drive ? (55, 65) : (85, 95))
        let warning = high.flatMap { (30...150).contains($0) ? $0 : nil } ?? defaults.0
        let severe = critical.flatMap { (30...150).contains($0) && $0 > warning ? $0 : nil }
        return (warning, severe ?? max(defaults.1, warning + 5))
    }

    static func evaluate(_ report: MetricsResponse, at date: Date) -> Self {
        let data = report.latest
        var issues = [HealthIssue]()
        func threshold(_ code: String, _ resource: Resource, _ name: String,
                       _ value: Double?, _ unit: ReadingUnit, _ warning: Double, _ critical: Double) {
            guard let value, value.isFinite, value >= warning else { return }
            issues.append(.notice(code, resource, name + " · " + unit.format(value), critical: value >= critical))
        }
        func percent(_ used: Double?, _ total: Double?) -> Double? {
            guard let total, total > 0, let used, (0...total).contains(used) else { return nil }
            return 100 * used / total
        }
        threshold("swap", .memory, tr("Swap used"), percent(data.swapUsedBytes, data.swapTotalBytes), .percent, 80, 101)
        let sensors = data.temperatureSensors.filter { $0.status == "valid" && ($0.currentC ?? 0) > 0 }
        for sensor in sensors {
            let (warn, severe) = limits(role: sensor.role, high: sensor.highC, critical: sensor.criticalC)
            let name = sensor.displayName ?? sensor.rawName
            if sensor.alarm == true, let value = sensor.currentC, value.isFinite, value < warn {
                issues.append(.notice("sensor." + sensor.id, .temperature,
                                      name + " · " + ReadingUnit.celsius.format(value)))
            } else {
                threshold("sensor." + sensor.id, .temperature, name, sensor.currentC, .celsius, warn, severe)
            }
        }
        if !sensors.contains(where: { $0.role.lowercased().contains("cpu") }) {
            threshold("cpuTemp", .temperature, tr("CPU temperature"), data.cpuTemperatureC, .celsius, 85, 95)
        }
        for gpu in data.gpus where gpu.temperatureSource != "cpuPackageShared" {
            if !sensors.contains(where: { $0.instanceId == gpu.id && $0.role.lowercased().contains("gpu") }) {
                threshold("gpuTemp." + gpu.id, .temperature, gpu.name, gpu.temperatureC, .celsius, 83, 90)
            }
        }
        for disk in data.disks {
            threshold("diskTemp." + disk.id, .disk, disk.name, disk.temperatureC, .celsius, 55, 65)
            if let status = disk.healthStatus?.lowercased(), ["bad", "caution"].contains(status) {
                let reason = disk.healthReason ?? (status == "bad" ? tr("Critical") : tr("Warning"))
                issues.append(.notice("smart." + disk.id, .disk, disk.name + " · SMART · " + reason,
                                      critical: status == "bad"))
            }
            if let health = disk.healthPercent, (0...20).contains(health) {
                issues.append(.notice("health." + disk.id, .disk,
                                      disk.name + " · " + tr("Health") + " " + ReadingUnit.percent.format(health),
                                      critical: health <= 10))
            }
        }
        for pool in data.storagePools where pool.enabled != false {
            let prefix = pool.name + " · "
            if pool.active == false {
                issues.append(.notice("inactive." + pool.id, .storage, prefix + tr("Inactive")))
            } else {
                threshold("pool." + pool.id, .storage, prefix + tr("Used"),
                          percent(pool.usedBytes, pool.totalBytes), .percent, 85, 95)
            }
            if let metadata = pool.metadataPercent, (0...100).contains(metadata) {
                threshold("meta." + pool.id, .storage, prefix + tr("Metadata"), metadata, .percent, 80, 90)
            }
            if let health = pool.health,
               ["degraded", "faulted", "unavail", "error", "bad", "suspended"].contains(where: health.lowercased().contains) {
                issues.append(.notice("poolHealth." + pool.id, .storage, prefix + health, critical: true))
            }
        }
        return Self(date: date, issues: issues)
    }
}

/// The badge counts online issues across the fleet. A section instead counts
/// offline devices once and reports coverage only for its own online keys.
struct AttentionSummary {
    let queue: [Concern]
    let critical, warning, offline, unknown, online, checked: Int
    let failed, hasReadings: Bool

    init(fleet: FleetHealth, attention: AppAttention, group: String?,
         details: [DeviceKey: AttentionReading], failures: Set<DeviceKey>, now: Date) {
        let devices = fleet.devices.filter { group == nil || $0.group == group }
        let keys = Set(devices.filter { $0.state == .online }.map(\.key))
        queue = attention.concerns.filter { group == nil || $0.device.group == group }
        let alerts = queue.filter { keys.contains($0.id) }.flatMap(\.issues)
        critical = alerts.filter { $0.severity == .critical }.count
        warning = alerts.count - critical
        offline = Set(queue.filter { $0.device.state == .offline }.map(\.id)).count
        unknown = devices.filter { $0.state == .unknown }.count
        online = keys.count
        checked = keys.subtracting(failures).filter { details[$0]?.isFresh(at: now) == true }.count
        failed = !keys.isDisjoint(with: failures)
        hasReadings = devices.contains { device in
            keys.contains(device.key) && Resource.monitored.contains { device.percentage($0) != nil }
        }
    }

    var complete: Bool { hasReadings && checked == online && unknown == 0 }
}

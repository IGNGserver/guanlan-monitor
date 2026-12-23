import Foundation

/// Metric names are localization keys. Wire keys independently determine
/// whether a collector has enabled the reading.
struct MetricChoice: Identifiable, Sendable {
    struct Source: Identifiable, Sendable {
        let instance: String?
        let name: String
        let condition: MetricCondition
        let samples: [SamplePoint]

        var id: String { instance.map { Data($0.utf8).base64EncodedString() } ?? "all:" }
        var trace: Trace { Trace(id: id, name: name, points: samples) }
    }

    let name: String
    let key: String
    let unit: ReadingUnit
    var sources: [Source]
    var id: String { name }

    func selected(_ selection: [String]) -> [Source] {
        if selection.isEmpty { return Array(sources.prefix(1)) }
        return selection.compactMap { id in sources.first { $0.id == id } }
    }
}

extension MetricsResponse {
    /// Match instances by stable hardware ID. The first source for each
    /// monitored resource is the device-wide series behind Attention.
    func choices(for resource: Resource) -> [MetricChoice] {
        var choices = [MetricChoice]()
        let s = series
        func add(_ name: String, _ key: String, _ unit: ReadingUnit, _ points: [SamplePoint],
                 id: String? = nil, label: String = "Entire device", disabled: Bool = false) {
            let condition: MetricCondition = disabled ? .disabled : self.condition(key, instance: id, block: resource)
            let source = MetricChoice.Source(instance: id, name: label, condition: condition,
                                             samples: condition == .disabled ? [] : points)
            if let index = choices.firstIndex(where: { $0.name == name }) {
                choices[index].sources.append(source)
            } else {
                choices.append(MetricChoice(name: name, key: key, unit: unit, sources: [source]))
            }
        }
        switch resource {
        case .cpu:
            add("Usage", "cpuUsage", .percent, s.cpuUsagePercent)
            add("Frequency", "cpuFrequency", .megahertz, s.cpuFrequencyMHz)
            add("Temperature", "cpuTemperature", .celsius, s.cpuTemperatureC)
            for cpu in s.cpus {
                add("Usage", "cpuUsage", .percent, cpu.usagePercent, id: cpu.id, label: cpu.name)
                add("Frequency", "cpuFrequency", .megahertz, cpu.frequencyMHz, id: cpu.id, label: cpu.name)
                add("Temperature", "cpuTemperature", .celsius, cpu.temperatureC, id: cpu.id, label: cpu.name)
            }
        case .memory:
            add("Usage", "memoryUsage", .percent, s.memoryUsagePercent)
            add("Used", "memoryUsage", .bytes, s.memoryUsedBytes)
            add("Available", "memoryAvailable", .bytes, s.memoryAvailableBytes)
            add("Cached", "memoryCached", .bytes, s.memoryCachedBytes)
            add("Committed", "memoryCommitted", .bytes, s.memoryCommittedBytes)
            add("Commit limit", "memoryCommitted", .bytes, s.memoryCommitLimitBytes)
            add("Swap usage", "swapUsage", .percent, s.swapUsagePercent)
            add("Swap used", "swapUsage", .bytes, s.swapUsedBytes)
        case .disk:
            add("Usage", "diskUsage", .percent, s.diskUsagePercent)
            add("Used", "diskUsage", .bytes, s.diskUsedBytes)
            add("Read", "diskRead", .rate, s.diskReadBytesPerSec)
            add("Write", "diskWrite", .rate, s.diskWriteBytesPerSec)
            for disk in s.disks {
                let name = disk.name == disk.mountPoint ? disk.name : "\(disk.name) \(disk.mountPoint)"
                add("Usage", "diskUsage", .percent, disk.usagePercent, id: disk.id, label: name)
                add("Used", "diskUsage", .bytes, disk.usedBytes, id: disk.id, label: name)
                add("Read", "diskRead", .rate, disk.readBytesPerSec, id: disk.id, label: name)
                add("Write", "diskWrite", .rate, disk.writeBytesPerSec, id: disk.id, label: name)
                add("Activity", "diskActivity", .percent, disk.activePercent, id: disk.id, label: name)
                add("Temperature", "diskHealth", .celsius, disk.temperatureC, id: disk.id, label: name)
            }
        case .storage:
            for pool in s.storagePools {
                add("Usage", "storagePools", .percent, pool.usagePercent, id: pool.id, label: pool.name)
                add("Used", "storagePools", .bytes, pool.usedBytes, id: pool.id, label: pool.name)
                add("Available", "storagePools", .bytes, pool.availableBytes, id: pool.id, label: pool.name)
                add("Capacity", "storagePools", .bytes, pool.totalBytes, id: pool.id, label: pool.name)
            }
        case .network:
            add("Received", "networkRxRate", .rate, s.networkRxBytesPerSec)
            add("Sent", "networkTxRate", .rate, s.networkTxBytesPerSec)
            add("Received total", "networkTraffic", .bytes, s.trafficRxBytes)
            add("Sent total", "networkTraffic", .bytes, s.trafficTxBytes)
            for nic in s.networks {
                add("Received", "networkRxRate", .rate, nic.rxBytesPerSec, id: nic.id, label: nic.name)
                add("Sent", "networkTxRate", .rate, nic.txBytesPerSec, id: nic.id, label: nic.name)
                add("Received total", "networkTraffic", .bytes, nic.trafficRxBytes, id: nic.id, label: nic.name)
                add("Sent total", "networkTraffic", .bytes, nic.trafficTxBytes, id: nic.id, label: nic.name)
            }
        case .gpu:
            add("Usage", "gpuUsage", .percent, s.gpuUsagePercent)
            add("Video memory", "gpuMemory", .percent, s.gpuMemoryUsagePercent)
            add("Video memory used", "gpuMemory", .bytes, s.gpuMemoryUsedBytes)
            add("Frequency", "gpuFrequency", .megahertz, s.gpuFrequencyMHz)
            add("Temperature", "gpuTemperature", .celsius, s.gpuTemperatureC)
            add("Encode", "gpuEncode", .percent, s.gpuEncodePercent)
            add("Decode", "gpuDecode", .percent, s.gpuDecodePercent)
            for gpu in s.gpus {
                add("Usage", "gpuUsage", .percent, gpu.usagePercent, id: gpu.id, label: gpu.name)
                add("Video memory", "gpuMemory", .percent, gpu.memoryUsagePercent, id: gpu.id, label: gpu.name)
                add("Video memory used", "gpuMemory", .bytes, gpu.memoryUsedBytes, id: gpu.id, label: gpu.name)
                add("Frequency", "gpuFrequency", .megahertz, gpu.frequencyMHz, id: gpu.id, label: gpu.name)
                add("Temperature", "gpuTemperature", .celsius, gpu.temperatureC, id: gpu.id, label: gpu.name)
                add("Encode", "gpuEncode", .percent, gpu.encodePercent, id: gpu.id, label: gpu.name)
                add("Decode", "gpuDecode", .percent, gpu.decodePercent, id: gpu.id, label: gpu.name)
            }
        case .temperature:
            for sensor in s.temperatureSensors {
                add("Temperature", "temperatureSources", .celsius, sensor.currentC, id: sensor.id, label: sensor.name)
            }
        case .fan:
            for fan in s.fans {
                let latestFan = latest.fans.first { $0.id.utf8.elementsEqual(fan.id.utf8) }
                add("Speed", "fanRpm", .rpm, fan.rpm, id: fan.id, label: fan.name,
                    disabled: latestFan?.rpmStatus == "disabled")
            }
        case .system:
            add("Processes", "systemOverview", .count, s.systemProcessCount)
            add("Threads", "systemOverview", .count, s.systemThreadCount)
            add("Handles", "systemOverview", .count, s.systemHandleCount)
        }
        return choices
    }
}

enum FleetMetric: String, CaseIterable, Sendable {
    case cpu = "CPU", memory = "Memory", disk = "Disk", network = "Network"
    case received = "Received", sent = "Sent"

    var unit: ReadingUnit {
        switch self {
        case .cpu, .memory, .disk: .percent
        case .network, .received, .sent: .rate
        }
    }

    var resource: Resource {
        switch self {
        case .cpu: .cpu
        case .memory: .memory
        case .disk: .disk
        case .network, .received, .sent: .network
        }
    }

    struct Readings: Sendable {
        var points: [SamplePoint] = []
        var missingCapacity = false
        var partial = false
    }

    func samples(_ row: OverviewInstanceSeries, summary: DeviceSummary? = nil) -> [SamplePoint] {
        readings(row, summary: summary).points
    }

    func readings(_ row: OverviewInstanceSeries, summary: DeviceSummary?) -> Readings {
        guard summary == nil || summary?.key == DeviceKey(row.deviceId) else { return Readings() }
        func valid(_ metric: String, _ points: [SamplePoint]) -> [SamplePoint] {
            guard !row.unavailableMetrics.contains(metric) else { return [] }
            return points.filter { $0.value.isFinite && $0.value >= 0 && $0.timestamp.timeIntervalSinceReferenceDate.isFinite }
        }
        func percentages(_ points: [SamplePoint], total: Double?) -> Readings {
            guard let total, total.isFinite, total > 0 else { return Readings(missingCapacity: !points.isEmpty) }
            return Readings(points: points.compactMap { point in
                guard point.value <= total else { return nil }
                return SamplePoint(timestamp: point.timestamp, value: point.value / total * 100)
            })
        }
        switch self {
        case .cpu: return Readings(points: valid("cpuUsage", row.cpuUsagePercent).filter { $0.value <= 100 })
        case .memory: return percentages(valid("memoryUsage", row.memoryUsedBytes), total: summary?.memoryTotalBytes)
        case .disk: return percentages(valid("diskUsage", row.diskUsedBytes), total: summary?.diskTotalBytes)
        case .received: return Readings(points: valid("networkRxRate", row.networkRxBytesPerSec))
        case .sent: return Readings(points: valid("networkTxRate", row.networkTxBytesPerSec))
        case .network:
            var rates = [Date: (rx: Double?, tx: Double?)]()
            for point in valid("networkRxRate", row.networkRxBytesPerSec) {
                rates[point.timestamp, default: (nil, nil)].rx = point.value
            }
            for point in valid("networkTxRate", row.networkTxBytesPerSec) {
                rates[point.timestamp, default: (nil, nil)].tx = point.value
            }
            var result = Readings()
            for date in rates.keys.sorted() {
                guard let entry = rates[date] else { continue }
                let value: Double
                if let rx = entry.rx, let tx = entry.tx {
                    value = rx + tx
                } else if let single = entry.rx ?? entry.tx {
                    result.partial = true
                    value = single
                } else { continue }
                if value.isFinite { result.points.append(SamplePoint(timestamp: date, value: value)) }
            }
            return result
        }
    }
}

import Foundation

struct DeviceMetricOption: Decodable, Sendable {
    let key: String
    let available: Bool
}

struct DeviceMetricConfigResponse: Decodable, Sendable {
    let deviceId: String
    @HubList var availableMetrics: [DeviceMetricOption]
    // Omission is the legacy "all" default. An empty list disables collection.
    let enabledMetrics: [String]?
    let enabledDeviceIds: [String: [String]]?
    let instanceMetricConfig: [String: [String]]?
}

struct MetricsResponse: Decodable, Sendable {
    let device: DeviceSummary
    let status: String
    let lastSeenAt: Date?
    let window: String
    let rangeStart: Date
    let rangeEnd: Date
    let sampling: SeriesSampling?
    let incremental: Bool?
    let enabledMetrics: [String]?
    let enabledDeviceIds: [String: [String]]?
    let instanceMetricConfig: [String: [String]]?
    @HubList var availableMetrics: [DeviceMetricOption]
    let latest: MetricsLatest
    let series: MetricSeries
    let provenance: MetricsProvenance?
}

struct MetricQuality: Decodable, Sendable {
    let state: String
    let source: String?
    let reason: String?
    let observedAt: Date?
}

struct MachineProfile: Decodable, Sendable {
    let virtualMachine: Bool
    let virtualizationSignals: [String]?
    let appleSilicon: Bool?
    let smcKeys: Int?
    let smcTemperatureSensors: Int?
    let smcFans: Int?
}

struct MetricsProvenance: Decodable, Sendable {
    let cpuBaseFrequencyMHz: Double?
    let machine: MachineProfile?
    let metricQuality: [String: MetricQuality]?
}

struct MetricsLatest: Decodable, Sendable {
    let hardwareSampledAt: Date?
    let cpuTemperatureSampledAt: Date?
    let system: SystemStats?
    let cpuUsagePercent: Double?
    let cpuFrequencyMHz: Double?
    let cpuTemperatureC: Double?
    let memoryUsedBytes: Double?
    let memoryTotalBytes: Double?
    let memoryAvailableBytes: Double?
    let memoryCachedBytes: Double?
    let memoryCommittedBytes: Double?
    let memoryCommitLimitBytes: Double?
    let memorySpeedMHz: Double?
    let memorySlotCount: Int?
    let memoryFormFactor: String?
    let memoryType: String?
    let memoryCompressedBytes: Double?
    let memoryPressureLevel: String?
    let power: PowerStats?
    let battery: BatteryStats?
    let thermal: ThermalStats?
    let swapUsedBytes: Double?
    let swapTotalBytes: Double?
    let diskUsedBytes: Double?
    let diskTotalBytes: Double?
    let networkRxBytesPerSec: Double?
    let networkTxBytesPerSec: Double?
    @HubList var cpuPackages: [CpuPackageStats]
    @HubList var disks: [DiskDeviceStats]
    @HubList var storagePools: [StoragePoolStats]
    @HubList var networkInterfaces: [NetworkInterfaceStats]
    @HubList var gpus: [GpuDeviceStats]
    @HubList var temperatureSensors: [TemperatureSensorReading]
    @HubList var sensorBackends: [SensorBackendStatus]
    @HubList var fans: [FanSensorStats]
    @HubList var unavailableMetrics: [String]
}

struct SystemStats: Decodable, Sendable {
    let processCount: Int?
    let threadCount: Int?
    let handleCount: Int?
    let uptimeSeconds: Double?
}

struct CpuPackageStats: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let model: String?
    let socketIndex: Int?
    let coreCount: Int?
    let logicalCount: Int?
    let l2CacheBytes: Double?
    let l3CacheBytes: Double?
    let frequencyMHz: Double?
    let usagePercent: Double?
    let temperatureC: Double?
}

struct DiskDeviceStats: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let mountPoint: String
    let filesystem: String?
    let model: String?
    let vendor: String?
    let sourceKey: String?
    let physicalDevice: String?
    let temperatureC: Double?
    let healthStatus: String?
    let healthReason: String?
    let healthPercent: Double?
    let activePercent: Double?
    let averageResponseMs: Double?
    let interfaceType: String?
    let totalBytes: Double?
    let usedBytes: Double?
    @HubList var smartAttributes: [DiskSmartAttribute]
}

struct DiskSmartAttribute: Decodable, Identifiable, Sendable {
    let id: Int
    let name: String
    let value: Double
    let threshold: Double
}

struct StoragePoolStats: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let kind: String
    let source: String?
    let node: String?
    let mountPoint: String?
    let device: String?
    let active: Bool?
    let enabled: Bool?
    let shared: Bool?
    let totalBytes: Double?
    let usedBytes: Double?
    let availableBytes: Double?
    let dataPercent: Double?
    let metadataPercent: Double?
    let health: String?
}

struct NetworkInterfaceStats: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let model: String?
    let macAddress: String?
    @HubList var ipv4: [String]
    @HubList var ipv6: [String]
    let rxBytesPerSec: Double?
    let txBytesPerSec: Double?
    let totalRxBytes: Double?
    let totalTxBytes: Double?
    let linkSpeedMbps: Double?
    let connectionType: String?
    let signalStrengthPercent: Double?
    let rssiDbm: Double?
    let noiseDbm: Double?
}

struct GpuDeviceStats: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let utilizationPercent: Double?
    let encodeUtilizationPercent: Double?
    let decodeUtilizationPercent: Double?
    let frequencyMHz: Double?
    let integrated: Bool?
    let memoryKind: String?
    let memoryUsedBytes: Double?
    let memoryTotalBytes: Double?
    let temperatureC: Double?
    let temperatureSource: String?
    let driverVersion: String?
    let fanRpm: Double?
    let fanPercent: Double?
}

struct TemperatureSensorReading: Decodable, Identifiable, Sendable {
    let id: String
    let source: String
    let backend: String?
    let hardware: String?
    let instanceId: String?
    let rawName: String
    let displayName: String?
    let role: String
    let currentC: Double?
    let observedAt: Date?
    let highC: Double?
    let criticalC: Double?
    let emergencyC: Double?
    let alarm: Bool?
    let status: String
    let confidence: String
    let note: String?
}

struct SensorBackendStatus: Decodable, Identifiable, Sendable {
    let id: String
    let label: String
    let ok: Bool
    let detail: String?
}

struct FanSensorStats: Decodable, Identifiable, Sendable {
    let id: String
    let label: String
    let interface: String
    private let rawRPM: Double?
    let rpmStatus: String?
    let controlMode: String?
    let targetTemperatureC: Double?
    let minPwmPercent: Double?
    let maxPwmPercent: Double?
    let channelState: String?
    let note: String?

    // The Hub masks disabled readings with rpm=0. Observed zero is meaningful.
    var rpm: Double? { rpmStatus == nil || rpmStatus == "observed" ? rawRPM : nil }

    private enum CodingKeys: String, CodingKey {
        case id, label, interface, rawRPM = "rpm", rpmStatus, controlMode
        case targetTemperatureC, minPwmPercent, maxPwmPercent, channelState, note
    }
}

struct PowerStats: Decodable, Sendable {
    let observedAt: Date
    let source: String
    let systemWatts: Double?
    let inputWatts: Double?
    let cpuWatts: Double?
    let gpuWatts: Double?
    let aneWatts: Double?
    let dramWatts: Double?
    let mediaWatts: Double?
    let adapterRatedWatts: Double?
    let externalPower: Bool?
}

struct BatteryStats: Decodable, Sendable {
    let observedAt: Date
    let source: String
    let chargePercent: Double?
    let healthPercent: Double?
    let cycleCount: Int?
    let temperatureC: Double?
    let netPowerWatts: Double?
    let charging: Bool?
    let externalPower: Bool?
    let fullyCharged: Bool?
    let condition: String?
}

struct ThermalStats: Decodable, Sendable {
    let observedAt: Date
    let source: String
    let pressureLevel: String
}

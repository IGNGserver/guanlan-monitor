import Foundation

struct MetricSeries: Decodable, Sendable {
    @HubList var cpuUsagePercent: [SamplePoint]
    @HubList var cpuFrequencyMHz: [SamplePoint]
    @HubList var cpuTemperatureC: [SamplePoint]
    @HubList var gpuUsagePercent: [SamplePoint]
    @HubList var gpuEncodePercent: [SamplePoint]
    @HubList var gpuDecodePercent: [SamplePoint]
    @HubList var gpuFrequencyMHz: [SamplePoint]
    @HubList var gpuMemoryUsagePercent: [SamplePoint]
    @HubList var gpuMemoryUsedBytes: [SamplePoint]
    @HubList var gpuTemperatureC: [SamplePoint]
    @HubList var memoryUsagePercent: [SamplePoint]
    @HubList var swapUsagePercent: [SamplePoint]
    @HubList var memoryUsedBytes: [SamplePoint]
    @HubList var swapUsedBytes: [SamplePoint]
    @HubList var memoryAvailableBytes: [SamplePoint]
    @HubList var memoryCachedBytes: [SamplePoint]
    @HubList var memoryCommittedBytes: [SamplePoint]
    @HubList var memoryCommitLimitBytes: [SamplePoint]
    @HubList var systemProcessCount: [SamplePoint]
    @HubList var systemThreadCount: [SamplePoint]
    @HubList var systemHandleCount: [SamplePoint]
    @HubList var diskUsagePercent: [SamplePoint]
    @HubList var diskUsedBytes: [SamplePoint]
    @HubList var diskReadBytesPerSec: [SamplePoint]
    @HubList var diskWriteBytesPerSec: [SamplePoint]
    @HubList var networkRxBytesPerSec: [SamplePoint]
    @HubList var networkTxBytesPerSec: [SamplePoint]
    @HubList var trafficRxBytes: [SamplePoint]
    @HubList var trafficTxBytes: [SamplePoint]
    @HubList var cpus: [CpuMetricSeries]
    @HubList var disks: [DiskMetricSeries]
    @HubList var storagePools: [StoragePoolMetricSeries]
    @HubList var networks: [NetworkMetricSeries]
    @HubList var gpus: [GpuMetricSeries]
    @HubList var fans: [FanMetricSeries]
    @HubList var temperatureSensors: [TemperatureMetricSeries]
}

struct CpuMetricSeries: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    @HubList var usagePercent: [SamplePoint]
    @HubList var frequencyMHz: [SamplePoint]
    @HubList var temperatureC: [SamplePoint]
}

struct DiskMetricSeries: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let mountPoint: String
    @HubList var totalBytes: [SamplePoint]
    @HubList var usagePercent: [SamplePoint]
    @HubList var activePercent: [SamplePoint]
    @HubList var usedBytes: [SamplePoint]
    @HubList var readBytesPerSec: [SamplePoint]
    @HubList var writeBytesPerSec: [SamplePoint]
    @HubList var temperatureC: [SamplePoint]
}

struct StoragePoolMetricSeries: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let kind: String
    @HubList var totalBytes: [SamplePoint]
    @HubList var usedBytes: [SamplePoint]
    @HubList var availableBytes: [SamplePoint]
    @HubList var usagePercent: [SamplePoint]
}

struct NetworkMetricSeries: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    @HubList var rxBytesPerSec: [SamplePoint]
    @HubList var txBytesPerSec: [SamplePoint]
    @HubList var trafficRxBytes: [SamplePoint]
    @HubList var trafficTxBytes: [SamplePoint]
}

struct GpuMetricSeries: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    @HubList var usagePercent: [SamplePoint]
    @HubList var encodePercent: [SamplePoint]
    @HubList var decodePercent: [SamplePoint]
    @HubList var frequencyMHz: [SamplePoint]
    @HubList var memoryUsagePercent: [SamplePoint]
    @HubList var memoryUsedBytes: [SamplePoint]
    @HubList var temperatureC: [SamplePoint]
}

struct FanMetricSeries: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let interface: String
    @HubList var rpm: [SamplePoint]
}

struct TemperatureMetricSeries: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    @HubList var currentC: [SamplePoint]
}

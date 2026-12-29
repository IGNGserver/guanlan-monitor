import type {
  AgentIdentity,
  AgentMetricsPayload,
  DeviceBlockKey,
  DeviceMetricKey,
  DeviceDetail,
  DeviceRealtimeEvent,
  DeviceSummary,
  DiskDeviceStats,
  GpuMemoryKind,
  MetricSeries,
  MetricWindow,
  TrafficCalendarMode,
  TrafficCalendarResponse
} from "@dsc/shared";

export interface DeviceRealtimeState {
  identity: AgentIdentity;
  status: "online" | "offline";
  lastSeenAt: string;
  latest: AgentMetricsPayload;
}

export interface TimeSeriesRecord {
  timestamp: number;
  hardwareSampledAt?: string;
  cpuTemperatureSampledAt?: string;
  cpuUsagePercent: number;
  cpuFrequencyMHz: number;
  cpuTemperatureC: number;
  gpuUsagePercent: number;
  gpuEncodePercent: number;
  gpuDecodePercent: number;
  gpuFrequencyMHz: number;
  gpuMemoryUsagePercent: number;
  gpuTemperatureC: number;
  memoryUsagePercent: number;
  swapUsagePercent: number;
  memoryUsedBytes: number;
  swapUsedBytes: number;
  diskUsagePercent: number;
  diskUsedBytes: number;
  diskReadBytesPerSec: number;
  diskWriteBytesPerSec: number;
  networkRxBytesPerSec: number;
  networkTxBytesPerSec: number;
  trafficRxBytes: number;
  trafficTxBytes: number;
  cpus?: InstanceMetricRecord[];
  disks?: InstanceMetricRecord[];
  networks?: InstanceMetricRecord[];
  gpus?: InstanceMetricRecord[];
  fans?: InstanceMetricRecord[];
  recordedDetails?: {
    metricQuality?: AgentMetricsPayload["metricQuality"];
    unavailableMetrics?: AgentMetricsPayload["unavailableMetrics"];
    hardwareSampledAt?: string;
    cpuTemperatureSampledAt?: string;
    aggregatedInstances?: {
      cpus: InstanceMetricRecord[];
      networks: InstanceMetricRecord[];
      fans: InstanceMetricRecord[];
    };
    system?: Partial<AgentMetricsPayload["system"]>;
    memory?: Partial<AgentMetricsPayload["memory"]>;
    cpuPackages?: AgentMetricsPayload["cpuPackages"];
    disks?: AgentMetricsPayload["disks"];
    storagePools?: Array<Partial<NonNullable<AgentMetricsPayload["storagePools"]>[number]> & { id: string }>;
    networkInterfaces?: AgentMetricsPayload["networkInterfaces"];
    gpus?: AgentMetricsPayload["gpus"];
    fans?: AgentMetricsPayload["fans"];
    temperatureSensors?: Array<Partial<NonNullable<AgentMetricsPayload["temperatureSensors"]>[number]> & { id: string }>;
    diskRate?: AgentMetricsPayload["diskRate"];
    networkRate?: AgentMetricsPayload["networkRate"];
    power?: AgentMetricsPayload["power"];
    battery?: AgentMetricsPayload["battery"];
    thermal?: AgentMetricsPayload["thermal"];
  };
  sampleCount?: number;
}

export interface InstanceMetricRecord {
  id: string;
  name?: string;
  socketIndex?: number;
  interface?: string;
  macAddress?: string;
  ipv4?: string[];
  ipv6?: string[];
  coreCount?: number;
  logicalCount?: number;
  l3CacheBytes?: number;
  mountPoint?: string;
  filesystem?: string;
  model?: string;
  vendor?: string;
  physicalDevice?: string;
  interfaceType?: string | null;
  totalBytes?: number;
  usagePercent?: number;
  usedBytes?: number;
  readBytesPerSec?: number;
  writeBytesPerSec?: number;
  activePercent?: number;
  rxBytesPerSec?: number;
  txBytesPerSec?: number;
  trafficRxBytes?: number;
  trafficTxBytes?: number;
  encodePercent?: number;
  decodePercent?: number;
  frequencyMHz?: number;
  memoryUsagePercent?: number;
  memoryUsedBytes?: number;
  memoryTotalBytes?: number;
  integrated?: boolean;
  memoryKind?: GpuMemoryKind | null;
  temperatureC?: number | null;
  healthStatus?: string | null;
  healthReason?: string | null;
  healthPercent?: number | null;
  smartAttributes?: DiskDeviceStats["smartAttributes"];
  temperatureSource?: string | null;
  rpm?: number;
}

export interface DeviceRecord {
  deviceId: string;
  name: string;
  status: "open" | "closed";
  sortOrder: number;
  group?: string | null;
  registeredAt: string;
  updatedAt: string;
}

export class InvalidDeviceGroupNameError extends Error {
  constructor() {
    super("invalid_group_name");
    this.name = "InvalidDeviceGroupNameError";
  }
}

export class DeviceNotFoundError extends Error {
  readonly deviceId: string;

  constructor(deviceId: string) {
    super("device_not_found");
    this.name = "DeviceNotFoundError";
    this.deviceId = deviceId;
  }
}

export class DeviceIdConflictError extends Error {
  readonly deviceId: string;

  constructor(deviceId: string) {
    super("device_id_conflict");
    this.name = "DeviceIdConflictError";
    this.deviceId = deviceId;
  }
}

/** Identity changes are refused while an Agent is reporting: a live Agent would
 * re-register the old id on its next sample. */
export class DeviceOnlineError extends Error {
  readonly deviceId: string;

  constructor(deviceId: string) {
    super("device_online");
    this.name = "DeviceOnlineError";
    this.deviceId = deviceId;
  }
}

export interface DeviceRegistrationOptions {
  reopenClosed?: boolean;
  /** Authoritative steady ingest may skip an unchanged registry touch. */
  skipUnchanged?: boolean;
}

export interface DeviceRepository {
  init?(): Promise<void>;
  registerOrUpdateDevice(
    deviceId: string,
    name?: string,
    options?: DeviceRegistrationOptions
  ): Promise<DeviceRecord>;
  listOpenDevices(): Promise<DeviceRecord[]>;
  getOpenDevice(deviceId: string): Promise<DeviceRecord | null>;
  /** Rename an offline device id and its stored history atomically. */
  renameDevice(deviceId: string, nextDeviceId: string): Promise<DeviceRecord>;
  deleteDevice(deviceId: string): Promise<void>;
  reorderDevices(deviceIds: string[]): Promise<void>;
  updateDeviceGroup(deviceIds: string[], group: string | null): Promise<void>;
  syncDeviceGroupMembers?(assignDeviceIds: string[], group: string | null, removeDeviceIds: string[]): Promise<void>;
}

export interface Repositories {
  realtime: RealtimeRepository;
  history: HistoryRepository;
  devices: DeviceRepository;
}

export interface RealtimeRepository {
  upsert(state: DeviceRealtimeState): Promise<void>;
  markOfflineIfMatch(
    deviceId: string,
    expectedLastSeenAt: string,
    offlineState: DeviceRealtimeState
  ): Promise<boolean>;
  getDevice(deviceId: string): Promise<DeviceRealtimeState | null>;
  listDevices(): Promise<DeviceRealtimeState[]>;
  /** Narrow read models; older/local adapters may retain the compatible fallback. */
  listSummaries?(): Promise<RealtimeDeviceSummary[]>;
  listExpiredDevices?(cutoff: number, limit?: number): Promise<DeviceRealtimeState[]>;
  checkReadiness?(): Promise<void>;
  remove(deviceId: string): Promise<void>;
  appendSeries(deviceId: string, bucket: MetricWindow, point: TimeSeriesRecord, maxPoints: number): Promise<void>;
  readSeries(deviceId: string, bucket: MetricWindow): Promise<TimeSeriesRecord[]>;
  clearSeries(deviceId: string): Promise<void>;
}

/** Internal inventory projection: display aliases must not rename registry records. */
export interface RealtimeDeviceSummary extends DeviceSummary {
  registrationHostname?: string;
}

export interface HistoryRepository {
  checkReadiness?(): Promise<void>;
  getTrafficSeries(deviceId: string, start: number, end: number): Promise<TrafficHistoryPoint[]>;
  insertMinutePoint(deviceId: string, point: TimeSeriesRecord): Promise<void>;
  insertHourlyPoint(deviceId: string, point: TimeSeriesRecord): Promise<void>;
  getHistoricalSeries(deviceId: string, bucket: MetricWindow): Promise<TimeSeriesRecord[]>;
  /** Narrow overview read; local/older adapters can keep the full-series fallback. */
  getOverviewSeries?(deviceId: string, bucket: MetricWindow): Promise<OverviewRecord[]>;
  clearDeviceHistory(deviceId: string): Promise<void>;
  getTrafficCalendar(
    deviceId: string,
    mode: TrafficCalendarMode,
    anchorDate: string,
    selectedStart?: string
  ): Promise<TrafficCalendarResponse>;
  listKnownDevices(): Promise<Array<{ deviceId: string; lastSeenAt: string }>>;
  runRetentionCleanup?(batchSize?: number, now?: Date): Promise<void>;
  /** Drain buffered durable writes before shutting the pool down. */
  flushWrites?(): Promise<void>;
}

/** Resolved legacy capacity fallbacks, without hardware detail/instance payloads. */
export interface OverviewRecord {
  timestamp: number;
  cpuUsagePercent: number;
  memoryUsedBytes: number;
  diskUsedBytes: number;
  networkRxBytesPerSec: number;
  networkTxBytesPerSec: number;
  metricQuality?: AgentMetricsPayload["metricQuality"];
  unavailableMetrics?: AgentMetricsPayload["unavailableMetrics"];
}

export interface TrafficHistoryPoint {
  timestamp: number;
  trafficRxBytes: number;
  trafficTxBytes: number;
}

export interface DeviceQueryResult {
  summary: DeviceSummary;
  detail: DeviceDetail;
  latest: AgentMetricsPayload;
}

export type DeviceEventEmitter = (event: DeviceRealtimeEvent) => void;

export interface AggregatedWindowConfig {
  bucket: MetricWindow;
  maxPoints: number;
}

export interface SessionValue {
  issuedAt: string;
  expiresAt: string;
  credentialVersion: string;
}

export interface FanNoteStore {
  get(deviceId: string): Promise<Record<string, string>>;
  set(deviceId: string, fanId: string, note: string): Promise<void>;
}

export interface DeviceMetricConfigStore {
  get(deviceId: string): Promise<DeviceMetricConfigValue | null>;
  set(deviceId: string, value: DeviceMetricConfigValue): Promise<void>;
}

export interface DeviceMetricConfigValue {
  enabledMetrics: DeviceMetricKey[];
  enabledDeviceIds?: Partial<Record<DeviceBlockKey, string[]>>;
  instanceMetricConfig?: Record<string, DeviceMetricKey[]>;
}

export interface MetricAccumulator {
  bucketStartedAt: number;
  samples: TimeSeriesRecord[];
}

export interface ServerContext {
  repositories: Repositories;
  emitDeviceEvent: DeviceEventEmitter;
}

export interface MetricsResponse {
  device: DeviceDetail;
  status: DeviceSummary["status"];
  lastSeenAt: string | null;
  window: MetricWindow;
  rangeStart: string;
  rangeEnd: string;
  series: MetricSeries;
}

export interface DeviceViewerPresencePayload {
  viewerId: string;
  ttlSeconds?: number;
}

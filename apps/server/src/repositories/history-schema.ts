import type { InstanceMetricRecord, TimeSeriesRecord } from "../types.js";

export interface HistoryColumn {
  name: string;
  definition: string;
}

const BASE_COLUMNS: HistoryColumn[] = [
  { name: "device_id", definition: "VARCHAR(128) NOT NULL" },
  { name: "recorded_at", definition: "DATETIME NOT NULL" },
  { name: "cpu_usage_percent", definition: "DOUBLE NOT NULL" },
  { name: "cpu_frequency_mhz", definition: "DOUBLE NOT NULL DEFAULT 0" },
  { name: "cpu_temperature_c", definition: "DOUBLE NOT NULL DEFAULT 0" },
  { name: "gpu_usage_percent", definition: "DOUBLE NOT NULL DEFAULT 0" },
  { name: "gpu_encode_percent", definition: "DOUBLE NOT NULL DEFAULT 0" },
  { name: "gpu_decode_percent", definition: "DOUBLE NOT NULL DEFAULT 0" },
  { name: "gpu_frequency_mhz", definition: "DOUBLE NOT NULL DEFAULT 0" },
  { name: "gpu_memory_usage_percent", definition: "DOUBLE NOT NULL DEFAULT 0" },
  { name: "gpu_temperature_c", definition: "DOUBLE NOT NULL DEFAULT 0" },
  { name: "memory_usage_percent", definition: "DOUBLE NOT NULL" },
  { name: "swap_usage_percent", definition: "DOUBLE NOT NULL" },
  { name: "disk_usage_percent", definition: "DOUBLE NOT NULL" },
  { name: "disk_read_bytes_per_sec", definition: "DOUBLE NOT NULL" },
  { name: "disk_write_bytes_per_sec", definition: "DOUBLE NOT NULL" },
  { name: "network_rx_bytes_per_sec", definition: "DOUBLE NOT NULL" },
  { name: "network_tx_bytes_per_sec", definition: "DOUBLE NOT NULL" },
  { name: "traffic_rx_bytes", definition: "DOUBLE NOT NULL" },
  { name: "traffic_tx_bytes", definition: "DOUBLE NOT NULL" },
  { name: "disk_instances_json", definition: "JSON NULL" },
  { name: "gpu_instances_json", definition: "JSON NULL" },
  { name: "recorded_details_json", definition: "JSON NULL" },
  { name: "sample_count", definition: "INT NOT NULL DEFAULT 1" }
];

export const HISTORY_COLUMNS = BASE_COLUMNS;

const METRIC_UPDATE_ASSIGNMENTS = [
  "cpu_usage_percent = IF(sample_count >= VALUES(sample_count), cpu_usage_percent, VALUES(cpu_usage_percent))",
  "cpu_frequency_mhz = IF(sample_count >= VALUES(sample_count), cpu_frequency_mhz, VALUES(cpu_frequency_mhz))",
  "cpu_temperature_c = IF(sample_count >= VALUES(sample_count), cpu_temperature_c, VALUES(cpu_temperature_c))",
  "gpu_usage_percent = IF(sample_count >= VALUES(sample_count), gpu_usage_percent, VALUES(gpu_usage_percent))",
  "gpu_encode_percent = IF(sample_count >= VALUES(sample_count), gpu_encode_percent, VALUES(gpu_encode_percent))",
  "gpu_decode_percent = IF(sample_count >= VALUES(sample_count), gpu_decode_percent, VALUES(gpu_decode_percent))",
  "gpu_frequency_mhz = IF(sample_count >= VALUES(sample_count), gpu_frequency_mhz, VALUES(gpu_frequency_mhz))",
  "gpu_memory_usage_percent = IF(sample_count >= VALUES(sample_count), gpu_memory_usage_percent, VALUES(gpu_memory_usage_percent))",
  "gpu_temperature_c = IF(sample_count >= VALUES(sample_count), gpu_temperature_c, VALUES(gpu_temperature_c))",
  "memory_usage_percent = IF(sample_count >= VALUES(sample_count), memory_usage_percent, VALUES(memory_usage_percent))",
  "swap_usage_percent = IF(sample_count >= VALUES(sample_count), swap_usage_percent, VALUES(swap_usage_percent))",
  "disk_usage_percent = IF(sample_count >= VALUES(sample_count), disk_usage_percent, VALUES(disk_usage_percent))",
  "disk_read_bytes_per_sec = IF(sample_count >= VALUES(sample_count), disk_read_bytes_per_sec, VALUES(disk_read_bytes_per_sec))",
  "disk_write_bytes_per_sec = IF(sample_count >= VALUES(sample_count), disk_write_bytes_per_sec, VALUES(disk_write_bytes_per_sec))",
  "network_rx_bytes_per_sec = IF(sample_count >= VALUES(sample_count), network_rx_bytes_per_sec, VALUES(network_rx_bytes_per_sec))",
  "network_tx_bytes_per_sec = IF(sample_count >= VALUES(sample_count), network_tx_bytes_per_sec, VALUES(network_tx_bytes_per_sec))",
  "traffic_rx_bytes = IF(sample_count >= VALUES(sample_count), traffic_rx_bytes, VALUES(traffic_rx_bytes))",
  "traffic_tx_bytes = IF(sample_count >= VALUES(sample_count), traffic_tx_bytes, VALUES(traffic_tx_bytes))",
  "disk_instances_json = IF(sample_count >= VALUES(sample_count), disk_instances_json, VALUES(disk_instances_json))",
  "gpu_instances_json = IF(sample_count >= VALUES(sample_count), gpu_instances_json, VALUES(gpu_instances_json))",
  "recorded_details_json = IF(sample_count >= VALUES(sample_count), recorded_details_json, VALUES(recorded_details_json))",
  "sample_count = GREATEST(sample_count, VALUES(sample_count))"
];

/** Multi-row insert; VALUES(col) in the update clause resolves per inserted row. */
export function historyInsertSql(table: "device_minute_metrics" | "device_hourly_metrics"): string {
  return `INSERT INTO ${table} (${HISTORY_COLUMNS.map((column) => column.name).join(", ")})
    VALUES ?
    ON DUPLICATE KEY UPDATE ${METRIC_UPDATE_ASSIGNMENTS.join(",\n      ")}`;
}

export interface CreateHistoryTableOptions {
  partitioned?: boolean;
  now?: Date;
  retentionDays?: number;
  futureDays?: number;
}

export interface PartitionDefinition {
  name: string;
  lessThan: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BACKWARD_PARTITIONS = 90;
const PARTITION_NAME_PATTERN = /^p_(\d{4})(\d{2})(\d{2})$/;

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** Daily partition name for rows falling within the UTC calendar day. */
export function formatPartitionName(utcDate: Date): string {
  const year = String(utcDate.getUTCFullYear()).padStart(4, "0");
  const month = String(utcDate.getUTCMonth() + 1).padStart(2, "0");
  const day = String(utcDate.getUTCDate()).padStart(2, "0");
  return `p_${year}${month}${day}`;
}

/** Parse a `p_YYYYMMDD` partition name back into UTC midnight milliseconds. */
export function parsePartitionDate(name: string): number | null {
  const match = PARTITION_NAME_PATTERN.exec(name);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return ms;
}

/** Exclusive UTC midnight bound formatted for MySQL RANGE COLUMNS(recorded_at). */
export function formatPartitionBound(utcDate: Date): string {
  const year = String(utcDate.getUTCFullYear()).padStart(4, "0");
  const month = String(utcDate.getUTCMonth() + 1).padStart(2, "0");
  const day = String(utcDate.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day} 00:00:00`;
}

/**
 * Build daily range partitions covering `[startUtcDate, today + futureDays]`.
 *
 * `p_YYYYMMDD` stores rows with `YYYY-MM-DD 00:00:00 <= recorded_at < (YYYY-MM-DD + 1 day) 00:00:00`.
 * Backward span is capped at `MAX_BACKWARD_PARTITIONS` days so large retention
 * settings never pre-create thousands of empty partitions.
 */
export function buildMinutePartitionDefinitions(
  now: Date,
  startUtcDate: Date,
  futureDays = 7
): PartitionDefinition[] {
  const today = startOfUtcDay(now);
  const floor = new Date(today.getTime() - MAX_BACKWARD_PARTITIONS * DAY_MS);
  const requestedStart = startOfUtcDay(startUtcDate);
  const effectiveStart = requestedStart.getTime() < floor.getTime()
    ? floor
    : requestedStart.getTime() > today.getTime()
      ? today
      : requestedStart;
  const end = new Date(today.getTime() + Math.max(0, Math.floor(futureDays)) * DAY_MS);
  const definitions: PartitionDefinition[] = [];
  for (let cursor = effectiveStart.getTime(); cursor <= end.getTime(); cursor += DAY_MS) {
    const day = new Date(cursor);
    const nextDay = new Date(cursor + DAY_MS);
    definitions.push({
      name: formatPartitionName(day),
      lessThan: formatPartitionBound(nextDay)
    });
  }
  return definitions;
}

export function buildMinutePartitionClause(
  now: Date,
  startUtcDate: Date,
  futureDays = 7
): string {
  const definitions = buildMinutePartitionDefinitions(now, startUtcDate, futureDays);
  const lines = definitions.map(
    (def) => `        PARTITION ${def.name} VALUES LESS THAN ('${def.lessThan}')`
  );
  lines.push("        PARTITION p_future VALUES LESS THAN (MAXVALUE)");
  return `PARTITION BY RANGE COLUMNS(recorded_at) (\n${lines.join(",\n")}\n      )`;
}

export function createHistoryTableSql(
  table: "device_minute_metrics" | "device_hourly_metrics",
  uniqueKey: string,
  options: CreateHistoryTableOptions = {}
): string {
  const columnSql = HISTORY_COLUMNS.map((column) => `        ${column.name} ${column.definition}`).join(",\n");
  if (table === "device_minute_metrics" && options.partitioned) {
    const now = options.now ?? new Date();
    const retentionDays = Math.max(1, Math.min(options.retentionDays ?? 3, MAX_BACKWARD_PARTITIONS));
    const startDate = new Date(startOfUtcDay(now).getTime() - retentionDays * DAY_MS);
    const partitionClause = buildMinutePartitionClause(now, startDate, options.futureDays ?? 7);
    return `CREATE TABLE IF NOT EXISTS ${table} (
        id BIGINT NOT NULL AUTO_INCREMENT,
${columnSql},
        PRIMARY KEY (id, recorded_at),
        UNIQUE KEY ${uniqueKey} (device_id, recorded_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
      ${partitionClause}`;
  }
  return `CREATE TABLE IF NOT EXISTS ${table} (
        id BIGINT PRIMARY KEY AUTO_INCREMENT,
${columnSql},
        UNIQUE KEY ${uniqueKey} (device_id, recorded_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`;
}

function assignDefined<T extends Record<string, unknown>>(target: T, key: string, value: unknown): void {
  if (value !== undefined) target[key as keyof T] = value as T[keyof T];
}

function compactDiskInstance(disk: InstanceMetricRecord): Record<string, unknown> {
  const result: Record<string, unknown> = { id: disk.id, name: disk.name };
  assignDefined(result, "totalBytes", disk.totalBytes);
  assignDefined(result, "usagePercent", disk.usagePercent);
  assignDefined(result, "activePercent", disk.activePercent);
  assignDefined(result, "usedBytes", disk.usedBytes);
  assignDefined(result, "readBytesPerSec", disk.readBytesPerSec);
  assignDefined(result, "writeBytesPerSec", disk.writeBytesPerSec);
  assignDefined(result, "temperatureC", disk.temperatureC);
  return result;
}

function compactGpuInstance(
  gpu: InstanceMetricRecord,
  detailGpuBudgetById: Map<string, number>
): Record<string, unknown> {
  const result: Record<string, unknown> = { id: gpu.id, name: gpu.name };
  assignDefined(result, "integrated", gpu.integrated);
  assignDefined(result, "memoryKind", gpu.memoryKind);
  assignDefined(result, "usagePercent", gpu.usagePercent);
  assignDefined(result, "encodePercent", gpu.encodePercent);
  assignDefined(result, "decodePercent", gpu.decodePercent);
  assignDefined(result, "frequencyMHz", gpu.frequencyMHz);
  assignDefined(result, "memoryUsagePercent", gpu.memoryUsagePercent);
  assignDefined(result, "memoryUsedBytes", gpu.memoryUsedBytes);
  const memoryTotalBytes = gpu.memoryTotalBytes ?? detailGpuBudgetById.get(gpu.id);
  assignDefined(result, "memoryTotalBytes", memoryTotalBytes);
  assignDefined(result, "temperatureC", gpu.temperatureC);
  assignDefined(result, "temperatureSource", gpu.temperatureSource);
  return result;
}

function compactCpuInstance(cpu: InstanceMetricRecord): Record<string, unknown> {
  const result: Record<string, unknown> = { id: cpu.id, name: cpu.name };
  assignDefined(result, "socketIndex", cpu.socketIndex);
  assignDefined(result, "usagePercent", cpu.usagePercent);
  assignDefined(result, "frequencyMHz", cpu.frequencyMHz);
  assignDefined(result, "temperatureC", cpu.temperatureC);
  return result;
}

function compactNetworkInstance(network: InstanceMetricRecord): Record<string, unknown> {
  const result: Record<string, unknown> = { id: network.id };
  if (network.name && network.name !== network.id) {
    result.name = network.name;
  }
  if (typeof network.rxBytesPerSec === "number" && Number.isFinite(network.rxBytesPerSec) && network.rxBytesPerSec > 0) {
    result.rxBytesPerSec = network.rxBytesPerSec;
  }
  if (typeof network.txBytesPerSec === "number" && Number.isFinite(network.txBytesPerSec) && network.txBytesPerSec > 0) {
    result.txBytesPerSec = network.txBytesPerSec;
  }
  if (typeof network.trafficRxBytes === "number" && Number.isFinite(network.trafficRxBytes) && network.trafficRxBytes > 0) {
    result.trafficRxBytes = network.trafficRxBytes;
  }
  if (typeof network.trafficTxBytes === "number" && Number.isFinite(network.trafficTxBytes) && network.trafficTxBytes > 0) {
    result.trafficTxBytes = network.trafficTxBytes;
  }
  return result;
}

function compactFanInstance(fan: InstanceMetricRecord): Record<string, unknown> {
  const result: Record<string, unknown> = { id: fan.id, name: fan.name };
  assignDefined(result, "interface", fan.interface);
  assignDefined(result, "rpm", fan.rpm);
  return result;
}

export interface CompactHistoryPayload {
  disks: Array<Record<string, unknown>>;
  gpus: Array<Record<string, unknown>>;
  recordedDetails: Record<string, unknown> | null;
}

/**
 * Strip static hardware inventory, SMART attributes, and duplicated instance
 * arrays before persisting a row to MySQL. In-memory and Redis realtime records
 * stay completely untouched, and existing chart/overview readers remain
 * compatible with both legacy full rows and compacted rows.
 */
export function compactHistoryPoint(point: TimeSeriesRecord): CompactHistoryPayload {
  const details = point.recordedDetails;
  const detailGpuBudgetById = new Map<string, number>();
  for (const gpu of details?.gpus ?? []) {
    if (typeof gpu.memoryTotalBytes === "number" && Number.isFinite(gpu.memoryTotalBytes)) {
      detailGpuBudgetById.set(gpu.id, gpu.memoryTotalBytes);
    }
  }

  const disks = (point.disks ?? []).map(compactDiskInstance);
  const gpus = (point.gpus ?? []).map((gpu) => compactGpuInstance(gpu, detailGpuBudgetById));

  if (!details) {
    return { disks, gpus, recordedDetails: null };
  }

  const compactDetails: Record<string, unknown> = {};
  if (details.metricQuality && Object.keys(details.metricQuality).length > 0) {
    compactDetails.metricQuality = details.metricQuality;
  }
  if (details.unavailableMetrics?.length) {
    compactDetails.unavailableMetrics = details.unavailableMetrics;
  }
  if (details.hardwareSampledAt !== undefined) {
    compactDetails.hardwareSampledAt = details.hardwareSampledAt;
  }
  if (details.cpuTemperatureSampledAt !== undefined) {
    compactDetails.cpuTemperatureSampledAt = details.cpuTemperatureSampledAt;
  }
  if (details.memory) {
    const memory: Record<string, unknown> = {};
    assignDefined(memory, "usedBytes", details.memory.usedBytes);
    assignDefined(memory, "availableBytes", details.memory.availableBytes);
    assignDefined(memory, "cachedBytes", details.memory.cachedBytes);
    assignDefined(memory, "committedBytes", details.memory.committedBytes);
    assignDefined(memory, "commitLimitBytes", details.memory.commitLimitBytes);
    if (Object.keys(memory).length > 0) compactDetails.memory = memory;
  }
  if (details.system) {
    const system: Record<string, unknown> = {};
    assignDefined(system, "processCount", details.system.processCount);
    assignDefined(system, "threadCount", details.system.threadCount);
    assignDefined(system, "handleCount", details.system.handleCount);
    if (Object.keys(system).length > 0) compactDetails.system = system;
  }
  if (details.storagePools?.length) {
    compactDetails.storagePools = details.storagePools.map((pool) => {
      const compactPool: Record<string, unknown> = { id: pool.id };
      if (pool.active === false) compactPool.active = false;
      assignDefined(compactPool, "totalBytes", pool.totalBytes);
      assignDefined(compactPool, "usedBytes", pool.usedBytes);
      assignDefined(compactPool, "availableBytes", pool.availableBytes);
      return compactPool;
    });
  }
  if (details.temperatureSensors?.length) {
    const validSensors = details.temperatureSensors.flatMap((sensor) => {
      const isValid = sensor.status === undefined || sensor.status === "valid";
      if (!isValid || typeof sensor.currentC !== "number" || !Number.isFinite(sensor.currentC) || sensor.currentC <= 0) {
        return [];
      }
      const compactSensor: Record<string, unknown> = {
        id: sensor.id,
        currentC: sensor.currentC
      };
      if (sensor.observedAt !== undefined && sensor.observedAt !== details.hardwareSampledAt) {
        compactSensor.observedAt = sensor.observedAt;
      }
      return [compactSensor];
    });
    if (validSensors.length) {
      compactDetails.temperatureSensors = validSensors;
    }
  }

  const rawAggregated = details.aggregatedInstances;
  const cpus = (rawAggregated?.cpus ?? point.cpus ?? []).map(compactCpuInstance);
  const networks = (rawAggregated?.networks ?? point.networks ?? []).map(compactNetworkInstance);
  const fans = (rawAggregated?.fans ?? point.fans ?? []).map(compactFanInstance);
  if (cpus.length || networks.length || fans.length) {
    compactDetails.aggregatedInstances = { cpus, networks, fans };
  }

  return {
    disks,
    gpus,
    recordedDetails: Object.keys(compactDetails).length > 0 ? compactDetails : null
  };
}

/** DATETIME literal in UTC, independent of the MySQL session time zone. */
export function formatRecordedAt(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 19).replace("T", " ");
}

export function historyRowValues(deviceId: string, point: TimeSeriesRecord): unknown[] {
  const compacted = compactHistoryPoint(point);
  return [
    deviceId,
    formatRecordedAt(point.timestamp),
    point.cpuUsagePercent,
    point.cpuFrequencyMHz,
    point.cpuTemperatureC,
    point.gpuUsagePercent,
    point.gpuEncodePercent,
    point.gpuDecodePercent,
    point.gpuFrequencyMHz,
    point.gpuMemoryUsagePercent,
    point.gpuTemperatureC,
    point.memoryUsagePercent,
    point.swapUsagePercent,
    point.diskUsagePercent,
    point.diskReadBytesPerSec,
    point.diskWriteBytesPerSec,
    point.networkRxBytesPerSec,
    point.networkTxBytesPerSec,
    point.trafficRxBytes,
    point.trafficTxBytes,
    JSON.stringify(compacted.disks),
    JSON.stringify(compacted.gpus),
    JSON.stringify(compacted.recordedDetails),
    point.sampleCount ?? 1
  ];
}

export interface HistoryIndexDefinition {
  name: string;
  definition: string;
}

export const HISTORY_INDEXES: Record<"device_minute_metrics" | "device_hourly_metrics", HistoryIndexDefinition[]> = {
  device_minute_metrics: [
    { name: "idx_minute_recorded_at", definition: "(recorded_at)" }
  ],
  device_hourly_metrics: [
    { name: "idx_hourly_recorded_at", definition: "(recorded_at)" },
    { name: "idx_hourly_traffic_cover", definition: "(device_id, recorded_at, traffic_rx_bytes, traffic_tx_bytes)" }
  ]
};

/** Redundant indexes already covered by UNIQUE KEY (device_id, recorded_at). */
export const LEGACY_DUPLICATE_HISTORY_INDEXES: Record<"device_minute_metrics" | "device_hourly_metrics", readonly string[]> = {
  device_minute_metrics: ["idx_device_minute_recorded_at"],
  device_hourly_metrics: ["idx_device_recorded_at"]
};

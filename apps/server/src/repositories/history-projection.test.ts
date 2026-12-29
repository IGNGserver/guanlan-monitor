import assert from "node:assert/strict";
import test from "node:test";
import type mysql from "mysql2/promise";
import { MysqlHistoryRepository, mapHistoryRow } from "./history.js";
import {
  HISTORY_COLUMNS,
  HISTORY_INDEXES,
  LEGACY_DUPLICATE_HISTORY_INDEXES,
  buildMinutePartitionDefinitions,
  compactHistoryPoint,
  createHistoryTableSql,
  formatPartitionName,
  historyRowValues,
  parsePartitionDate
} from "./history-schema.js";
import { createHubContractPayload } from "../hub-contract-fixtures.js";
import { projectOverviewRecord } from "../overview.js";
import { averageRecord } from "../services/metrics.js";
import { payloadToTimeSeries, timeSeriesToMetricSeries } from "../utils.js";

test("traffic calendar queries only counter columns and passes the query timeout", async () => {
  const calls: Array<{ sql: string; values?: unknown[]; timeout?: number }> = [];
  const timestamp = Date.now();
  const pool = {
    query: async (query: { sql: string; values?: unknown[]; timeout?: number }) => {
      calls.push(query);
      return [[{ timestamp: String(timestamp), trafficRxBytes: "20", trafficTxBytes: "30" }], []];
    }
  } as unknown as mysql.Pool;
  const history = new MysqlHistoryRepository(pool, { queryTimeoutMs: 4321 });
  const result = await history.getTrafficCalendar("node", "day", new Date(timestamp).toISOString());
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.doesNotMatch(call.sql, /recorded_details_json|disk_instances_json|gpu_instances_json|cpu_usage_percent|SELECT\s+\*/i);
    assert.match(call.sql, /traffic_rx_bytes AS trafficRxBytes/);
    assert.equal(call.timeout, 4321);
    assert.equal(call.values?.[0], "node");
  }
  assert.ok(result.cells.length > 0);
});

test("history row tuples match the column contract and tables use binary ids", () => {
  const point = payloadToTimeSeries(createHubContractPayload({ deviceId: "row-contract" }));
  assert.equal(historyRowValues("row-contract", point).length, HISTORY_COLUMNS.length);
  const tableSql = createHistoryTableSql("device_minute_metrics", "uniq_device_minute");
  assert.match(tableSql, /DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin/);
  assert.match(tableSql, /id BIGINT PRIMARY KEY AUTO_INCREMENT/);
  assert.deepEqual(HISTORY_INDEXES.device_minute_metrics.map((index) => index.name), [
    "idx_minute_recorded_at"
  ]);
  assert.deepEqual(HISTORY_INDEXES.device_hourly_metrics.map((index) => index.name), [
    "idx_hourly_recorded_at",
    "idx_hourly_traffic_cover"
  ]);
  assert.deepEqual(LEGACY_DUPLICATE_HISTORY_INDEXES.device_minute_metrics, ["idx_device_minute_recorded_at"]);
  assert.deepEqual(LEGACY_DUPLICATE_HISTORY_INDEXES.device_hourly_metrics, ["idx_device_recorded_at"]);
});

test("compactHistoryPoint strips bulky static/SMART fields while preserving chart and overview fidelity", () => {
  const payload = createHubContractPayload({ deviceId: "compact-test" });
  payload.disks = [
    {
      ...payload.disks![0],
      model: "Samsung SSD 990 PRO 4TB",
      vendor: "Samsung",
      filesystem: "ext4",
      mountPoint: "/mnt/data",
      healthStatus: "good",
      healthReason: "SMART overall-health self-assessment test result: PASSED",
      healthPercent: 99,
      smartAttributes: Array.from({ length: 20 }, (_, index) => ({
        id: index + 1,
        name: `Attribute_${index + 1}`,
        rawValue: "123456789",
        value: 100,
        worst: 100,
        threshold: 0,
        status: "ok"
      }))
    }
  ];
  const raw = payloadToTimeSeries(payload);
  const aggregated = averageRecord([raw], raw.timestamp);
  const fullBytes = Buffer.byteLength(
    JSON.stringify([aggregated.disks ?? [], aggregated.gpus ?? [], aggregated.recordedDetails ?? null])
  );
  const compacted = compactHistoryPoint(aggregated);
  const compactBytes = Buffer.byteLength(
    JSON.stringify([compacted.disks, compacted.gpus, compacted.recordedDetails])
  );
  assert.ok(compactBytes < fullBytes, `expected compacted JSON (${compactBytes}) to be smaller than full (${fullBytes})`);
  assert.equal("disks" in (compacted.recordedDetails ?? {}), false);
  assert.equal("diskRate" in (compacted.recordedDetails ?? {}), false);
  assert.equal("cpuPackages" in (compacted.recordedDetails ?? {}), false);
  assert.equal("networkInterfaces" in (compacted.recordedDetails ?? {}), false);
  assert.equal("gpus" in (compacted.recordedDetails ?? {}), false);
  assert.equal("fans" in (compacted.recordedDetails ?? {}), false);
  assert.equal("power" in (compacted.recordedDetails ?? {}), false);
  assert.equal("battery" in (compacted.recordedDetails ?? {}), false);
  assert.equal("thermal" in (compacted.recordedDetails ?? {}), false);
  assert.equal("smartAttributes" in compacted.disks[0], false);
  assert.equal("model" in compacted.disks[0], false);
  assert.equal("mountPoint" in compacted.disks[0], false);
  assert.equal(compacted.gpus[0]?.memoryTotalBytes, payload.gpus[0]?.memoryTotalBytes);

  const roundTripped = mapHistoryRow({
    ...aggregated,
    diskInstancesJson: JSON.stringify(compacted.disks),
    gpuInstancesJson: JSON.stringify(compacted.gpus),
    recordedDetailsJson: JSON.stringify(compacted.recordedDetails)
  });
  const legacySeries = timeSeriesToMetricSeries([aggregated]);
  const compactSeries = timeSeriesToMetricSeries([roundTripped]);
  assert.deepEqual(compactSeries.cpuUsagePercent, legacySeries.cpuUsagePercent);
  assert.deepEqual(compactSeries.memoryUsedBytes, legacySeries.memoryUsedBytes);
  assert.deepEqual(compactSeries.diskUsedBytes, legacySeries.diskUsedBytes);
  assert.deepEqual(compactSeries.gpuMemoryUsagePercent, legacySeries.gpuMemoryUsagePercent);
  assert.deepEqual(compactSeries.gpuMemoryUsedBytes, legacySeries.gpuMemoryUsedBytes);
  assert.deepEqual(compactSeries.networkRxBytesPerSec, legacySeries.networkRxBytesPerSec);
  assert.deepEqual(compactSeries.networkTxBytesPerSec, legacySeries.networkTxBytesPerSec);
  assert.deepEqual(projectOverviewRecord(roundTripped), projectOverviewRecord(aggregated));

  // Verify noBudget / noGpuBudget gating still hides GPU memory % when budget is zero on compacted rows.
  const noBudgetPayload = createHubContractPayload({ deviceId: "no-budget" });
  noBudgetPayload.gpus = noBudgetPayload.gpus.map((gpu) => ({ ...gpu, memoryTotalBytes: 0, memoryUsedBytes: 0 }));
  noBudgetPayload.metricQuality = { gpuMemory: { state: "direct" } };
  const noBudgetAgg = averageRecord([payloadToTimeSeries(noBudgetPayload)], Date.now());
  const noBudgetCompact = compactHistoryPoint(noBudgetAgg);
  const noBudgetRow = mapHistoryRow({
    ...noBudgetAgg,
    diskInstancesJson: JSON.stringify(noBudgetCompact.disks),
    gpuInstancesJson: JSON.stringify(noBudgetCompact.gpus),
    recordedDetailsJson: JSON.stringify(noBudgetCompact.recordedDetails)
  });
  const noBudgetSeries = timeSeriesToMetricSeries([noBudgetRow]);
  assert.deepEqual(noBudgetSeries.gpuMemoryUsagePercent, []);
  assert.deepEqual(noBudgetSeries.gpus[0]?.memoryUsagePercent, []);
});

test("compactHistoryPoint slims temperatureSensors, storagePools, and idle networks with latest hydration", () => {
  const hardwareSampledAt = "2026-12-29T12:00:00.000Z";
  const distinctObservedAt = "2026-12-29T11:59:30.000Z";
  const payload = createHubContractPayload({ deviceId: "slim-v2" });
  payload.hardwareSampledAt = hardwareSampledAt;
  payload.temperatureSensors = [
    {
      id: "temp-cpu",
      source: "linux-hwmon",
      backend: "hwmon",
      hardware: "AMD Ryzen",
      rawName: "Tctl",
      displayName: "CPU Tctl",
      role: "cpu_package",
      confidence: "direct",
      status: "valid",
      currentC: 61.5,
      highC: 85,
      criticalC: 95,
      observedAt: hardwareSampledAt
    },
    {
      id: "temp-nvme",
      source: "linux-hwmon",
      backend: "nvme",
      hardware: "Samsung 990",
      rawName: "Composite",
      role: "unknown",
      confidence: "direct",
      status: "valid",
      currentC: 42,
      observedAt: distinctObservedAt
    },
    {
      id: "temp-dead",
      source: "linux-hwmon",
      rawName: "Dead",
      role: "unknown",
      confidence: "derived",
      status: "unavailable",
      currentC: null
    }
  ];
  payload.storagePools = [
    {
      id: "pool-zfs",
      name: "tank",
      kind: "zfs",
      node: "pve3",
      mountPoint: "/tank",
      active: true,
      shared: false,
      totalBytes: 4000,
      usedBytes: 1000,
      availableBytes: 3000
    }
  ];
  payload.networkInterfaces = [
    {
      id: "veth-idle",
      name: "veth-idle",
      rxBytesPerSec: 0,
      txBytesPerSec: 0,
      totalRxBytes: 0,
      totalTxBytes: 0
    },
    {
      id: "eth0",
      name: "Primary NIC",
      rxBytesPerSec: 1200,
      txBytesPerSec: 800,
      totalRxBytes: 50000,
      totalTxBytes: 25000
    }
  ];

  const raw = payloadToTimeSeries(payload);
  const aggregated = averageRecord([raw], raw.timestamp);
  const compacted = compactHistoryPoint(aggregated);
  const details = compacted.recordedDetails as Record<string, unknown>;
  const sensors = details.temperatureSensors as Array<Record<string, unknown>>;
  assert.deepEqual(sensors, [
    { id: "temp-cpu", currentC: 61.5 },
    { id: "temp-nvme", currentC: 42, observedAt: distinctObservedAt }
  ]);
  const pools = details.storagePools as Array<Record<string, unknown>>;
  assert.deepEqual(pools, [{ id: "pool-zfs", totalBytes: 4000, usedBytes: 1000, availableBytes: 3000 }]);
  const nets = (details.aggregatedInstances as { networks: Array<Record<string, unknown>> }).networks;
  assert.deepEqual(nets, [
    { id: "veth-idle" },
    { id: "eth0", name: "Primary NIC", rxBytesPerSec: 1200, txBytesPerSec: 800, trafficRxBytes: 50000, trafficTxBytes: 25000 }
  ]);

  const roundTripped = mapHistoryRow({
    ...aggregated,
    diskInstancesJson: JSON.stringify(compacted.disks),
    gpuInstancesJson: JSON.stringify(compacted.gpus),
    recordedDetailsJson: JSON.stringify(compacted.recordedDetails)
  });
  const legacySeries = timeSeriesToMetricSeries([aggregated]);
  const hydratedSeries = timeSeriesToMetricSeries([roundTripped], undefined, payload);
  assert.deepEqual(hydratedSeries.temperatureSensors, legacySeries.temperatureSensors.filter((s) => s.id !== "temp-dead"));
  assert.deepEqual(hydratedSeries.storagePools, legacySeries.storagePools);
  assert.deepEqual(hydratedSeries.networks, legacySeries.networks);

  // Without `latest`, compacted rows still produce safe id-based series.
  const bareSeries = timeSeriesToMetricSeries([roundTripped]);
  assert.equal(bareSeries.temperatureSensors[0]?.name, "temp-cpu");
  assert.equal(bareSeries.storagePools[0]?.name, "pool-zfs");
  assert.equal(bareSeries.networks[0]?.name, "veth-idle");
});

test("partition helpers emit off-by-one-free daily RANGE COLUMNS definitions", () => {
  const now = new Date("2026-12-29T10:00:00.000Z");
  const start = new Date("2026-12-26T05:00:00.000Z");
  const defs = buildMinutePartitionDefinitions(now, start, 2);
  assert.equal(defs[0].name, "p_20261226");
  assert.equal(defs[0].lessThan, "2026-12-27 00:00:00");
  assert.equal(defs.at(-1)?.name, "p_20261231");
  assert.equal(defs.at(-1)?.lessThan, "2027-01-01 00:00:00");
  assert.equal(formatPartitionName(new Date("2026-12-29T23:59:59.000Z")), "p_20261229");
  assert.equal(parsePartitionDate("p_20261229"), Date.UTC(2026, 11, 29));
  assert.equal(parsePartitionDate("p_future"), null);
  assert.equal(parsePartitionDate("p_20260230"), null);

  const sql = createHistoryTableSql("device_minute_metrics", "uniq_device_minute", {
    partitioned: true,
    now,
    retentionDays: 3,
    futureDays: 2
  });
  assert.match(sql, /PRIMARY KEY \(id, recorded_at\)/);
  assert.match(sql, /UNIQUE KEY uniq_device_minute \(device_id, recorded_at\)/);
  assert.match(sql, /PARTITION BY RANGE COLUMNS\(recorded_at\)/);
  assert.match(sql, /PARTITION p_20261226 VALUES LESS THAN \('2026-12-27 00:00:00'\)/);
  assert.match(sql, /PARTITION p_future VALUES LESS THAN \(MAXVALUE\)/);

  // Backward span is capped even with a huge retention window.
  const capped = buildMinutePartitionDefinitions(now, new Date("2020-01-01T00:00:00.000Z"), 2);
  assert.ok(capped.length <= 93);
});

test("ensureSchema drops legacy duplicate indexes and tolerates drop errors", async () => {
  const calls: string[] = [];
  const tables = ["device_minute_metrics", "device_hourly_metrics"] as const;
  const pool = {
    query: async (query: string | { sql: string }) => {
      const sql = typeof query === "string" ? query : query.sql;
      calls.push(sql);
      if (sql.includes("INFORMATION_SCHEMA.COLUMNS")) {
        return [tables.flatMap((table) => HISTORY_COLUMNS.map((column) => ({ tableName: table, columnName: column.name }))), []];
      }
      if (sql.includes("INFORMATION_SCHEMA.STATISTICS")) {
        return [[
          ...tables.flatMap((table) => HISTORY_INDEXES[table].map((index) => ({ tableName: table, indexName: index.name }))),
          { tableName: "device_minute_metrics", indexName: "idx_device_minute_recorded_at" },
          { tableName: "device_hourly_metrics", indexName: "idx_device_recorded_at" }
        ], []];
      }
      if (sql.includes("DROP INDEX idx_device_recorded_at")) {
        throw new Error("synthetic permission denied");
      }
      return [{}, []];
    }
  } as unknown as mysql.Pool;
  await new MysqlHistoryRepository(pool).init();
  assert.ok(calls.some((sql) => sql === "ALTER TABLE device_minute_metrics DROP INDEX idx_device_minute_recorded_at"));
  assert.ok(calls.some((sql) => sql === "ALTER TABLE device_hourly_metrics DROP INDEX idx_device_recorded_at"));
});

test("runRetentionCleanup skips deletion when disabled but still maintains future partitions", async () => {
  const calls: string[] = [];
  const now = new Date("2026-12-29T10:00:00.000Z");
  const pool = {
    query: async (query: string | { sql: string }) => {
      const sql = typeof query === "string" ? query : query.sql;
      calls.push(sql);
      if (sql.includes("INFORMATION_SCHEMA.PARTITIONS")) {
        return [[
          { partitionName: "p_20261224" },
          { partitionName: "p_20261229" },
          { partitionName: "p_future" }
        ], []];
      }
      return [{ affectedRows: 0 }, []];
    }
  } as unknown as mysql.Pool;
  const repo = new MysqlHistoryRepository(pool, { pruneEnabled: false, minuteRetentionDays: 3 });
  await repo.runRetentionCleanup(5000, now);
  assert.equal(calls.some((sql) => /DELETE FROM|DROP PARTITION/i.test(sql)), false);
  const reorg = calls.find((sql) => sql.includes("REORGANIZE PARTITION p_future"));
  assert.ok(reorg, "future partitions must still be created when pruning is disabled");
  assert.match(reorg, /PARTITION p_20261230 VALUES LESS THAN \('2026-12-31 00:00:00'\)/);
  assert.match(reorg, /PARTITION p_20270105 VALUES LESS THAN \('2027-01-06 00:00:00'\)/);
});

test("runRetentionCleanup drops strictly expired partitions and keeps boundary partition", async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const now = new Date("2026-12-29T10:00:00.000Z");
  const pool = {
    query: async (query: { sql: string; values?: unknown[] }) => {
      calls.push(query);
      if (query.sql.includes("INFORMATION_SCHEMA.PARTITIONS")) {
        return [[
          { partitionName: "p_20261224" },
          { partitionName: "p_20261225" },
          { partitionName: "p_20261226" },
          { partitionName: "p_20261229" },
          { partitionName: "p_future" }
        ], []];
      }
      return [{ affectedRows: 0 }, []];
    }
  } as unknown as mysql.Pool;
  const repo = new MysqlHistoryRepository(pool, {
    pruneEnabled: true,
    minuteRetentionDays: 3,
    hourlyRetentionDays: 180
  });
  await repo.runRetentionCleanup(500, now);
  const drop = calls.find((call) => call.sql.includes("DROP PARTITION"));
  assert.equal(drop?.sql, "ALTER TABLE device_minute_metrics DROP PARTITION p_20261224, p_20261225");
  const minuteDelete = calls.find((call) => call.sql.includes("DELETE FROM device_minute_metrics"));
  assert.deepEqual(minuteDelete?.values, [3, 500]);
  const hourlyDelete = calls.find((call) => call.sql.includes("DELETE FROM device_hourly_metrics"));
  assert.deepEqual(hourlyDelete?.values, [180, 500]);
});

test("runRetentionCleanup on unpartitioned table deletes expired rows and attempts partition migration", async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const now = new Date("2026-12-29T10:00:00.000Z");
  const pool = {
    query: async (query: { sql: string; values?: unknown[] }) => {
      calls.push(query);
      if (query.sql.includes("INFORMATION_SCHEMA.PARTITIONS")) {
        return [[{ partitionName: null }], []];
      }
      if (query.sql.includes("SELECT MIN(recorded_at)")) {
        return [[{ minRecordedAt: "2026-12-27 00:00:00" }], []];
      }
      if (query.sql.includes("PARTITION BY RANGE COLUMNS")) {
        throw new Error("synthetic alter failure");
      }
      return [{ affectedRows: 0 }, []];
    }
  } as unknown as mysql.Pool;
  const repo = new MysqlHistoryRepository(pool, {
    pruneEnabled: true,
    minuteRetentionDays: 5,
    hourlyRetentionDays: 90,
    minutePartitioningEnabled: true
  });
  await repo.runRetentionCleanup(250, now);
  const minuteDelete = calls.find((call) => call.sql.includes("DELETE FROM device_minute_metrics"));
  assert.deepEqual(minuteDelete?.values, [5, 250]);
  const migrate = calls.find((call) => call.sql.includes("PARTITION BY RANGE COLUMNS"));
  assert.ok(migrate);
  assert.match(migrate.sql, /DROP PRIMARY KEY, ADD PRIMARY KEY \(id, recorded_at\)/);
  assert.match(migrate.sql, /PARTITION p_20261227 VALUES LESS THAN \('2026-12-28 00:00:00'\)/);
  const hourlyDelete = calls.find((call) => call.sql.includes("DELETE FROM device_hourly_metrics"));
  assert.deepEqual(hourlyDelete?.values, [90, 250]);
});

test("history init batches schema discovery instead of 30 serial SHOW statements", async () => {
  const calls: string[] = [];
  const tables = ["device_minute_metrics", "device_hourly_metrics"] as const;
  const pool = {
    query: async (query: string | { sql: string }) => {
      const sql = typeof query === "string" ? query : query.sql;
      calls.push(sql);
      if (sql.includes("INFORMATION_SCHEMA.COLUMNS")) {
        return [tables.flatMap((table) => HISTORY_COLUMNS.map((column) => ({ tableName: table, columnName: column.name }))), []];
      }
      if (sql.includes("INFORMATION_SCHEMA.STATISTICS")) {
        return [tables.flatMap((table) => HISTORY_INDEXES[table].map((index) => ({ tableName: table, indexName: index.name }))), []];
      }
      return [{}, []];
    }
  } as unknown as mysql.Pool;
  await new MysqlHistoryRepository(pool).init();
  assert.equal(calls.filter((sql) => /^\s*SHOW\s+(COLUMNS|INDEX)/i.test(sql)).length, 0);
  assert.ok(calls.some((sql) => sql.includes("INFORMATION_SCHEMA.COLUMNS")));
  assert.ok(calls.some((sql) => sql.includes("INFORMATION_SCHEMA.STATISTICS")));
  assert.ok(calls.filter((sql) => sql.startsWith("CREATE TABLE IF NOT EXISTS")).length === 2);
});

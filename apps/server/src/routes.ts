import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { buildDeviceSummaries } from "./inventory-recovery.js";
import type {
  AgentCloudConfigSyncPayload,
  AuthLoginPayload,
  DeviceMetricOption,
  DeviceMetricConfigPayload,
  DeviceMetricKey,
  FanNotePayload,
  MetricSeries,
  MetricWindow,
  OverviewMetricsResponse,
  ReleaseChannel,
  SamplePoint,
  TrafficCalendarMode
} from "@dsc/shared";
import { isReservedDeviceGroupName, normalizeDeviceGroupName } from "@dsc/shared";
import { z } from "zod";
import { env } from "./config.js";
import { authRateLimiter, createSession, getBearerToken, parseSessionValue, renewSession, safeEqual } from "./auth.js";
import type { MetricsService } from "./services/metrics.js";
import { DeviceIdConflictError, DeviceNotFoundError, DeviceOnlineError, InvalidDeviceGroupNameError, type DeviceMetricConfigStore, type FanNoteStore, type Repositories, type SessionValue } from "./types.js";
import { deviceIdSchema } from "./live/schema.js";
import { ALL_DEVICE_METRIC_KEYS, filterAgentPayloadInstances, getAvailableMetrics, resolveCpuFrequencyMHz, resolveCpuTemperatureC, timeSeriesToMetricSeries, toDetail, toSummary } from "./utils.js";
import { getSystemVersionInfo, getUpdateInfo } from "./updates.js";
import { getHubUpdateStatus, HubUpdateError, requestHubUpdate } from "./hub-update.js";
import { isLegacyVirtualMachineId } from "./legacy-devices.js";
import { budgetSeries } from "./series-budget.js";
import { overviewToMetricSeries } from "./overview.js";
import { forEachBounded } from "./serial-queue.js";

const loginSchema = z.object({
  accessKey: z.string().min(1).max(512)
});

const metricsQuerySchema = z.object({
  window: z.enum(["1m", "5m", "15m", "1h", "6h", "24h", "1d", "7d", "1w", "30d", "1mo", "90d", "1y"]).default("5m"),
  pointBudget: z.coerce.number().int().min(16).max(2000).optional(),
  since: z.string().trim().min(1).max(64).refine((value) => Number.isFinite(Date.parse(value)), "invalid since timestamp").optional()
});

const trafficCalendarSchema = z.object({
  mode: z.enum(["day", "week", "month"]).default("day"),
  anchor: z.string().default(() => new Date().toISOString()),
  selectedStart: z.string().optional()
});

const fanNoteSchema = z.object({
  note: z.string().max(100)
});

const metricConfigSchema = z.object({
  enabledMetrics: z.array(
    z.enum([
      "cpuUsage",
      "cpuFrequency",
      "cpuTemperature",
      "cpuTopology",
      "systemOverview",
      "gpuUsage",
      "gpuEncode",
      "gpuDecode",
      "gpuFrequency",
      "gpuMemory",
      "gpuTemperature",
      "gpuDriverInfo",
      "temperatureSources",
      "memoryUsage",
      "swapUsage",
      "memoryAvailable",
      "memoryCached",
      "memoryCommitted",
      "memoryHardware",
      "diskUsage",
      "diskRead",
      "diskWrite",
      "diskMetadata",
      "diskActivity",
      "diskHealth",
      "storagePools",
      "networkRxRate",
      "networkTxRate",
      "networkTraffic",
      "networkIdentity",
      "fanRpm",
      "fanControl",
      "fanTargetTemperature",
      "fanPwm",
      "fanChannelState",
      "fanNote"
    ] satisfies [DeviceMetricKey, ...DeviceMetricKey[]])
  ),
  enabledDeviceIds: z.record(z.string(), z.array(z.string())).optional(),
  instanceMetricConfig: z.record(
    z.string(),
    z.array(
      z.enum([
        "cpuUsage",
        "cpuFrequency",
        "cpuTemperature",
        "cpuTopology",
        "systemOverview",
        "gpuUsage",
        "gpuEncode",
        "gpuDecode",
        "gpuFrequency",
        "gpuMemory",
        "gpuTemperature",
        "gpuDriverInfo",
        "temperatureSources",
        "memoryUsage",
        "swapUsage",
        "memoryAvailable",
        "memoryCached",
        "memoryCommitted",
        "memoryHardware",
        "diskUsage",
        "diskRead",
        "diskWrite",
        "diskMetadata",
        "diskActivity",
        "diskHealth",
        "networkRxRate",
        "networkTxRate",
        "networkTraffic",
        "networkIdentity",
        "fanRpm",
        "fanControl",
        "fanTargetTemperature",
        "fanPwm",
        "fanChannelState",
        "fanNote"
      ] satisfies [DeviceMetricKey, ...DeviceMetricKey[]])
    )
  ).optional()
});

const METRIC_WINDOW_DURATION_MS: Record<MetricWindow, number> = {
  "1m": 60 * 1000,
  "5m": 5 * 60 * 1000,
  "15m": 15 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "1w": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "1mo": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000,
  "1y": 365 * 24 * 60 * 60 * 1000
};

const updateQuerySchema = z.object({
  platform: z.enum([
    "hub",
    "web",
    "windows-gui",
    "linux-gui",
    "macos-gui",
    "android",
    "ios"
  ]),
  currentVersion: z.string().trim().min(1).optional(),
  currentChannel: z.enum(["stable", "test"]).optional(),
  arch: z.string().trim().min(1).optional()
});

const hubUpdateRequestSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/)
});

export interface RouteStores {
  fanNotes: FanNoteStore;
  metricConfigs: DeviceMetricConfigStore;
  removeLiveDevice?: (deviceId: string) => Promise<void>;
}

export async function registerRoutes(
  app: FastifyInstance,
  repositories: Repositories,
  metricsService: MetricsService,
  stores: RouteStores
) {
  const { fanNotes, metricConfigs } = stores;

  app.get("/api/system/version", async () => getSystemVersionInfo());

  app.get("/api/health/liveness", async () => ({ status: "ok" }));

  app.get("/api/health/readiness", async (_request, reply) => {
    // Check repositories / stores readiness
    try {
      if (repositories.realtime.checkReadiness) await repositories.realtime.checkReadiness();
      else await repositories.realtime.listDevices();
      await repositories.history?.checkReadiness?.();
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "not_ready" });
    }
  });

  app.get<{ Querystring: { platform: string; currentVersion?: string; currentChannel?: ReleaseChannel; arch?: string } }>(
    "/api/updates",
    async (request, reply) => {
      const parsed = updateQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_update_query" });
      }
      try {
        return await getUpdateInfo(parsed.data);
      } catch (error) {
        request.log.error({ error }, "update check failed");
        return reply.code(502).send({ error: "update_check_failed" });
      }
    }
  );

  app.get("/api/admin/hub-update-status", { preHandler: requireAuth }, async () => getHubUpdateStatus());

  app.post("/api/admin/hub-update", { preHandler: requireAuth }, async (request, reply) => {
    const parsed = hubUpdateRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_hub_update_request" });
    try {
      return await requestHubUpdate(parsed.data.version);
    } catch (error) {
      if (error instanceof HubUpdateError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      request.log.error({ error }, "hub update request failed");
      return reply.code(502).send({ error: "hub_update_request_failed" });
    }
  });

  app.post<{ Body: AuthLoginPayload }>("/api/auth/login", async (request, reply) => {
    const clientKey = request.ip;
    if (!authRateLimiter.allow(clientKey)) {
      reply.header("Retry-After", "60");
      return reply.code(429).send({ error: "too_many_login_attempts" });
    }
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_login_payload" });
    }
    const body = parsed.data;
    if (!safeEqual(body.accessKey, env.ACCESS_KEY)) {
      authRateLimiter.recordFailure(clientKey);
      return reply.code(401).send({ error: "invalid_credentials" });
    }
    authRateLimiter.clear(clientKey);
    setSession(reply, createSession(env.ACCESS_KEY));
    return { ok: true };
  });

  app.post("/api/auth/logout", async (_request, reply) => {
    reply.clearCookie("dsc_session", { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/session", async (request, reply) => {
    const session = getSession(request);
    if (!session) return reply.code(401).send({ error: "unauthorized" });
    // Opening the console or a background poll is activity too; keep the
    // browser's expiry sliding without changing the cache scope (issuedAt).
    refreshSession(reply, session);
    return { ok: true, issuedAt: session.issuedAt };
  });

  const deviceReorderSchema = z.object({
    deviceIds: z.array(z.string())
  });

  const groupNameFieldSchema = z
    .string()
    .max(256)
    .refine(
      (value) => !/[\u0000-\u001F\u007F]/.test(value) && Array.from(value.normalize("NFC").trim()).length <= 64,
      { message: "invalid_group_length" }
    )
    .nullable();

  const deviceGroupUpdateSchema = z
    .object({
      deviceIds: z.array(z.string().min(1)).max(500),
      removeDeviceIds: z.array(z.string().min(1)).max(500).optional(),
      group: groupNameFieldSchema
    })
    .refine(
      (payload) => payload.deviceIds.length > 0 || (payload.removeDeviceIds?.length ?? 0) > 0,
      { message: "empty_group_targets" }
    );

  const singleDeviceGroupSchema = z.object({
    group: groupNameFieldSchema
  });

  const sendDeviceSummariesWithEtag = async (request: FastifyRequest, reply: FastifyReply) => {
    const summaries = await buildDeviceSummaries(repositories, app.log);
    const serialized = JSON.stringify(summaries);
    const etag = `W/"${createHash("sha1").update(serialized).digest("base64url")}"`;
    reply.header("ETag", etag);
    reply.header("Cache-Control", "private, no-cache");
    const ifNoneMatch = String(request.headers["if-none-match"] ?? "").trim();
    if (ifNoneMatch && ifNoneMatch.split(",").some((candidate) => candidate.trim() === etag)) {
      return reply.code(304).send();
    }
    reply.header("Content-Type", "application/json; charset=utf-8");
    return reply.send(serialized);
  };

  app.get("/api/devices", { preHandler: requireAuth }, sendDeviceSummariesWithEtag);

  app.get("/api/instances", { preHandler: requireAuth }, sendDeviceSummariesWithEtag);

  app.get<{ Querystring: { window: MetricWindow } }>(
    "/api/overview/metrics",
    { preHandler: requireAuth },
    async (request, reply) => {
      const parsed = metricsQuerySchema.safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_metrics_query" });
      const query = parsed.data;
      const states = repositories.realtime.listSummaries
        ? await repositories.realtime.listSummaries()
        : (await repositories.realtime.listDevices()).map(toSummary);
      const instances: OverviewMetricsResponse["instances"] = [];
      await forEachBounded(states.entries(), async ([index, state]) => {
          const series = overviewToMetricSeries(
            await metricsService.getOverviewSeries(state.deviceId, query.window),
            query.window
          );
          instances[index] = {
            deviceId: state.deviceId,
            hostname: state.hostname,
            cpuUsagePercent: series.cpuUsagePercent,
            memoryUsedBytes: series.memoryUsedBytes,
            diskUsedBytes: series.diskUsedBytes,
            networkRxBytesPerSec: series.networkRxBytesPerSec,
            networkTxBytesPerSec: series.networkTxBytesPerSec,
            unavailableMetrics: state.unavailableMetrics ?? []
          };
      }, 4);
      return { window: query.window, instances: budgetSeries(instances, query.pointBudget),
        sampling: query.pointBudget ? { method: "minmax-v1", targetPoints: query.pointBudget } : undefined };
    }
  );

  app.delete<{ Params: { deviceId: string } }>("/api/devices/:deviceId", { preHandler: requireAuth }, async (request, reply) => {
    const { deviceId } = request.params;
    if (isLegacyVirtualMachineId(deviceId)) return reply.code(404).send({ error: "device_not_found" });
    await metricsService.removeDevice(deviceId, () => stores.removeLiveDevice?.(deviceId) ?? Promise.resolve());
    return { ok: true };
  });

  app.put<{ Params: { deviceId: string } }>("/api/devices/:deviceId/id", { preHandler: requireAuth }, async (request, reply) => {
    const { deviceId } = request.params;
    if (isLegacyVirtualMachineId(deviceId)) return reply.code(404).send({ error: "device_not_found" });
    const parsed = z.object({ deviceId: deviceIdSchema }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_device_id" });
    try {
      const record = await metricsService.renameDevice(
        deviceId,
        parsed.data.deviceId,
        (oldDeviceId) => stores.removeLiveDevice?.(oldDeviceId) ?? Promise.resolve()
      );
      return { ok: true, deviceId: record.deviceId };
    } catch (error) {
      if (error instanceof DeviceNotFoundError) return reply.code(404).send({ error: "device_not_found" });
      if (error instanceof DeviceIdConflictError) return reply.code(409).send({ error: "device_id_conflict" });
      if (error instanceof DeviceOnlineError) return reply.code(409).send({ error: "device_online" });
      throw error;
    }
  });

  app.put("/api/devices/reorder", { preHandler: requireAuth }, async (request, reply) => {
    const parsed = deviceReorderSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_reorder_payload" });
    }
    if (parsed.data.deviceIds.some(isLegacyVirtualMachineId)) {
      return reply.code(400).send({ error: "invalid_reorder_payload" });
    }
    await repositories.devices.reorderDevices(parsed.data.deviceIds);
    return { ok: true };
  });

  app.put("/api/devices/group", { preHandler: requireAuth }, async (request, reply) => {
    const parsed = deviceGroupUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_group_payload" });
    }
    const assignSet = new Set(parsed.data.deviceIds);
    const deviceIds = [...assignSet];
    const removeDeviceIds = [...new Set(parsed.data.removeDeviceIds ?? [])].filter((id) => !assignSet.has(id));
    const allIds = [...deviceIds, ...removeDeviceIds];
    if (!allIds.length || allIds.some(isLegacyVirtualMachineId)) {
      return reply.code(400).send({ error: "invalid_group_payload" });
    }
    const normalizedGroup = normalizeDeviceGroupName(parsed.data.group);
    if (normalizedGroup && isReservedDeviceGroupName(normalizedGroup)) {
      return reply.code(400).send({ error: "invalid_group_name" });
    }
    const openDevices = await repositories.devices.listOpenDevices();
    const openIds = new Set(openDevices.map((device) => device.deviceId));
    const missing = allIds.find((deviceId) => !openIds.has(deviceId));
    if (missing) return reply.code(404).send({ error: "device_not_found" });
    try {
      await metricsService.updateDeviceGroup(deviceIds, normalizedGroup, removeDeviceIds);
    } catch (error) {
      if (error instanceof InvalidDeviceGroupNameError) return reply.code(400).send({ error: "invalid_group_name" });
      if (error instanceof DeviceNotFoundError) return reply.code(404).send({ error: "device_not_found" });
      throw error;
    }
    return { ok: true, group: normalizedGroup };
  });

  app.put<{ Params: { deviceId: string } }>("/api/devices/:deviceId/group", { preHandler: requireAuth }, async (request, reply) => {
    const { deviceId } = request.params;
    if (isLegacyVirtualMachineId(deviceId)) {
      return reply.code(404).send({ error: "device_not_found" });
    }
    const parsed = singleDeviceGroupSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_group_payload" });
    }
    const normalizedGroup = normalizeDeviceGroupName(parsed.data.group);
    if (normalizedGroup && isReservedDeviceGroupName(normalizedGroup)) {
      return reply.code(400).send({ error: "invalid_group_name" });
    }
    const openDevice = await repositories.devices.getOpenDevice?.(deviceId)
      ?? (await repositories.devices.listOpenDevices()).find((device) => device.deviceId === deviceId)
      ?? null;
    if (!openDevice) return reply.code(404).send({ error: "device_not_found" });
    try {
      await metricsService.updateDeviceGroup([deviceId], normalizedGroup);
    } catch (error) {
      if (error instanceof InvalidDeviceGroupNameError) return reply.code(400).send({ error: "invalid_group_name" });
      if (error instanceof DeviceNotFoundError) return reply.code(404).send({ error: "device_not_found" });
      throw error;
    }
    return { ok: true, deviceId, group: normalizedGroup };
  });

  app.get<{ Params: { deviceId: string } }>("/api/devices/:deviceId", { preHandler: requireAuth }, async (request, reply) => {
    const state = await repositories.realtime.getDevice(request.params.deviceId);
    if (!state) return reply.code(404).send({ error: "device_not_found" });
    const openDevices = await repositories.devices.listOpenDevices();
    const record = openDevices.find((item) => item.deviceId === request.params.deviceId);
    return { ...toDetail(state), sortOrder: record?.sortOrder, group: record?.group ?? null };
  });

  app.get<{ Params: { deviceId: string }; Querystring: { window: MetricWindow; pointBudget?: string; since?: string } }>(
    "/api/devices/:deviceId/metrics",
    { preHandler: requireAuth },
    async (request, reply) => {
      const parsed = metricsQuerySchema.safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_metrics_query" });
      const query = parsed.data;
      const state = await repositories.realtime.getDevice(request.params.deviceId);
      if (!state) return reply.code(404).send({ error: "device_not_found" });
      const [notes, openDevices] = await Promise.all([
        fanNotes.get(request.params.deviceId),
        repositories.devices.listOpenDevices()
      ]);
      const record = openDevices.find((item) => item.deviceId === request.params.deviceId);
      const baseAvailableMetrics = getAvailableMetrics(state);
      const metricConfig = await metricsService.getMetricConfig(request.params.deviceId);
      const enabledMetrics = metricConfig.enabledMetrics;
      const latest = filterAgentPayloadInstances(state.latest, metricConfig);

      const series = sanitizeUnsupportedMetricSeries(
        alignMetricSeriesToWindow(
          timeSeriesToMetricSeries(
            await metricsService.getSeries(request.params.deviceId, query.window),
            metricConfig,
            latest
          ),
          query.window
        ),
        baseAvailableMetrics
      );
      const availableMetrics = markSeriesBackedMetricAvailability(baseAvailableMetrics, series);
      const budgeted = budgetSeries(series, query.pointBudget);
      const sinceMs = query.since !== undefined ? Date.parse(query.since) : Number.NaN;
      const responseSeries = Number.isFinite(sinceMs) ? filterMetricSeriesSince(budgeted, sinceMs) : budgeted;
      const rangeEnd = new Date();
      const rangeStart = new Date(rangeEnd.getTime() - METRIC_WINDOW_DURATION_MS[query.window]);
      return {
        ...(Number.isFinite(sinceMs) ? { incremental: true } : {}),
        device: { ...toDetail(state), sortOrder: record?.sortOrder, group: record?.group ?? null },
        status: state.status,
        lastSeenAt: state.lastSeenAt,
        window: query.window,
        rangeStart: rangeStart.toISOString(),
        rangeEnd: rangeEnd.toISOString(),
        enabledMetrics,
        enabledDeviceIds: metricConfig.enabledDeviceIds ?? {},
        instanceMetricConfig: metricConfig.instanceMetricConfig ?? {},
        availableMetrics,
        // Side-car metadata: an older Hub serving the same payload cannot
        // reproduce a field that was never part of the snapshot, and the
        // rollback acceptance check compares `latest` byte for byte.
        provenance: {
          cpuBaseFrequencyMHz: latest.cpuBaseFrequencyMHz ?? null,
          machine: latest.machine ?? null,
          metricQuality: latest.metricQuality ?? {}
        },
        latest: {
          hardwareSampledAt: latest.hardwareSampledAt ?? null,
          cpuTemperatureSampledAt: latest.cpuTemperatureSampledAt ?? null,
          system: state.latest.system,
          cpuUsagePercent: state.latest.cpuUsagePercent,
          cpuFrequencyMHz: resolveCpuFrequencyMHz(latest),
          cpuTemperatureC: resolveCpuTemperatureC(latest),
          cpuPackages: latest.cpuPackages ?? [],
          memoryUsedBytes: latest.memory.usedBytes,
          memoryTotalBytes: latest.memory.totalBytes,
          memoryAvailableBytes: latest.memory.availableBytes,
          memoryCachedBytes: latest.memory.cachedBytes,
          memoryCommittedBytes: latest.memory.committedBytes,
          memoryCommitLimitBytes: latest.memory.commitLimitBytes,
          memorySpeedMHz: latest.memory.speedMHz ?? null,
          memorySlotCount: latest.memory.slotCount ?? null,
          memoryFormFactor: latest.memory.formFactor ?? null,
          memoryType: latest.memory.memoryType ?? null,
          memoryCompressedBytes: latest.memory.compressedBytes ?? null,
          memoryPressureLevel: latest.memory.pressureLevel ?? null,
          power: latest.power ?? null,
          battery: latest.battery ?? null,
          thermal: latest.thermal ?? null,
          swapUsedBytes: latest.memory.swapUsedBytes,
          swapTotalBytes: latest.memory.swapTotalBytes,
          diskUsedBytes: latest.diskUsage.usedBytes,
          diskTotalBytes: latest.diskUsage.totalBytes,
          networkRxBytesPerSec: latest.networkRate.rxBytesPerSec,
          networkTxBytesPerSec: latest.networkRate.txBytesPerSec,
          disks: latest.disks ?? [],
          storagePools: enabledMetrics.includes("storagePools") ? latest.storagePools ?? [] : [],
          networkInterfaces: latest.networkInterfaces ?? [],
          gpus: latest.gpus,
          temperatureSensors: latest.temperatureSensors ?? [],
          sensorBackends: latest.sensorBackends ?? [],
          unavailableMetrics: latest.unavailableMetrics ?? [],
          fans: (latest.fans ?? []).map((fan) => {
            const rpmEnabled = enabledMetrics.includes("fanRpm") &&
              (metricConfig.instanceMetricConfig?.[fan.id]?.includes("fanRpm") ?? true);
            return {
              ...fan,
              rpm: rpmEnabled ? fan.rpm : 0,
              rpmStatus: rpmEnabled ? fan.rpmStatus : "disabled",
              note: notes[fan.id] ?? fan.note ?? ""
            };
          })
        },
        series: responseSeries,
        sampling: query.pointBudget ? { method: "minmax-v1", targetPoints: query.pointBudget } : undefined
      };
    }
  );

  app.get<{ Params: { deviceId: string }; Querystring: { mode: TrafficCalendarMode; anchor: string; selectedStart?: string } }>(
    "/api/devices/:deviceId/traffic-calendar",
    { preHandler: requireAuth },
    async (request, reply) => {
      const parsed = trafficCalendarSchema.safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_traffic_calendar_query" });
      const query = parsed.data;
      const state = await repositories.realtime.getDevice(request.params.deviceId);
      if (!state) return reply.code(404).send({ error: "device_not_found" });
      return metricsService.getTrafficCalendar(
        request.params.deviceId,
        query.mode,
        query.anchor,
        query.selectedStart
      );
    }
  );

  app.put<{ Params: { deviceId: string; fanId: string }; Body: FanNotePayload }>(
    "/api/devices/:deviceId/fans/:fanId/note",
    { preHandler: requireAuth },
    async (request, reply) => {
      if (isLegacyVirtualMachineId(request.params.deviceId)) return reply.code(404).send({ error: "device_not_found" });
      const parsed = fanNoteSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_fan_note_payload" });
      const body = parsed.data;
      await fanNotes.set(request.params.deviceId, request.params.fanId, body.note);
      return { ok: true, deviceId: request.params.deviceId, fanId: request.params.fanId, note: body.note };
    }
  );

  app.get<{ Params: { deviceId: string } }>("/api/devices/:deviceId/metric-config", { preHandler: requireAuth }, async (request, reply) => {
    const state = await repositories.realtime.getDevice(request.params.deviceId);
    if (!state) return reply.code(404).send({ error: "device_not_found" });
    const config = await metricConfigs.get(request.params.deviceId);
    return {
      deviceId: request.params.deviceId,
      availableMetrics: getAvailableMetrics(state),
      enabledMetrics: config?.enabledMetrics ?? ALL_DEVICE_METRIC_KEYS,
      enabledDeviceIds: config?.enabledDeviceIds ?? {},
      instanceMetricConfig: config?.instanceMetricConfig ?? {}
    };
  });

  app.put<{ Params: { deviceId: string }; Body: DeviceMetricConfigPayload }>(
    "/api/devices/:deviceId/metric-config",
    { preHandler: requireAuth },
    async (request, reply) => {
      const state = await repositories.realtime.getDevice(request.params.deviceId);
      if (!state) return reply.code(404).send({ error: "device_not_found" });
      const parsed = metricConfigSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_metric_config_payload" });
      const body = parsed.data;
      await metricsService.setEnabledMetrics(request.params.deviceId, {
        enabledMetrics: body.enabledMetrics,
        enabledDeviceIds: body.enabledDeviceIds ?? {},
        instanceMetricConfig: body.instanceMetricConfig ?? {}
      });
      return {
        deviceId: request.params.deviceId,
        availableMetrics: getAvailableMetrics(state),
        enabledMetrics: body.enabledMetrics,
        enabledDeviceIds: body.enabledDeviceIds ?? {},
        instanceMetricConfig: body.instanceMetricConfig ?? {}
      };
    }
  );

  app.post<{ Body: AgentCloudConfigSyncPayload }>("/api/agent/device-config", async (request, reply) => {
    if (rejectInsecureAgentTransport(request, reply)) return;
    const clientKey = request.ip;
    if (!authRateLimiter.allow(clientKey)) {
      reply.header("Retry-After", "60");
      return reply.code(429).send({ error: "too_many_auth_attempts" });
    }
    const token = getBearerToken(request.headers.authorization);
    if (!token || !safeEqual(token, env.ACCESS_KEY)) {
      authRateLimiter.recordFailure(clientKey);
      return reply.code(401).send({ error: "unauthorized_agent" });
    }
    authRateLimiter.clear(clientKey);

    const parsed = metricConfigSchema.extend({
      deviceId: z.string().min(1)
    }).safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_device_config_payload" });
    }
    const body = parsed.data;
    if (body.deviceId.startsWith("vm:")) {
      return reply.code(400).send({ error: "invalid_device_config_payload" });
    }
    const instanceMetricConfig = Object.fromEntries(
      Object.entries(body.instanceMetricConfig ?? {}).filter(([deviceId]) => !deviceId.startsWith("vm:"))
    );

    await metricsService.setEnabledMetrics(body.deviceId, {
      enabledMetrics: body.enabledMetrics,
      enabledDeviceIds: body.enabledDeviceIds ?? {},
      instanceMetricConfig
    });

    const state = await repositories.realtime.getDevice(body.deviceId);
    return {
      deviceId: body.deviceId,
      availableMetrics: state ? getAvailableMetrics(state) : [],
      enabledMetrics: body.enabledMetrics,
      enabledDeviceIds: body.enabledDeviceIds ?? {},
      instanceMetricConfig
    };
  });

  app.get("/api/agent/ping", async (request, reply) => {
    if (rejectInsecureAgentTransport(request, reply)) return;
    const clientKey = request.ip;
    if (!authRateLimiter.allow(clientKey)) {
      reply.header("Retry-After", "60");
      return reply.code(429).send({ error: "too_many_auth_attempts" });
    }
    const token = getBearerToken(request.headers.authorization);
    if (!token || !safeEqual(token, env.ACCESS_KEY)) {
      authRateLimiter.recordFailure(clientKey);
      return reply.code(401).send({ error: "unauthorized_agent" });
    }
    authRateLimiter.clear(clientKey);

    return {
      ok: true,
      serverTime: new Date().toISOString()
    };
  });

  app.get<{ Querystring: { deviceId: string } }>("/api/agent/device-state", async (request, reply) => {
    if (rejectInsecureAgentTransport(request, reply)) return;
    const clientKey = request.ip;
    if (!authRateLimiter.allow(clientKey)) {
      reply.header("Retry-After", "60");
      return reply.code(429).send({ error: "too_many_auth_attempts" });
    }
    const token = getBearerToken(request.headers.authorization);
    if (!token || !safeEqual(token, env.ACCESS_KEY)) {
      authRateLimiter.recordFailure(clientKey);
      return reply.code(401).send({ error: "unauthorized_agent" });
    }
    authRateLimiter.clear(clientKey);

    const parsed = z.string().min(1).safeParse(request.query.deviceId);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_device_id" });
    const deviceId = parsed.data;
    const state = await repositories.realtime.getDevice(deviceId);
    if (!state) {
      return reply.code(404).send({ error: "device_not_found" });
    }

    return {
      deviceId,
      status: state.status,
      lastSeenAt: state.lastSeenAt,
      latest: state.latest
    };
  });

}

function rejectInsecureAgentTransport(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!env.AGENT_REQUIRE_HTTPS) {
    return false;
  }

  if (request.protocol === "https") return false;

  reply.code(400).send({ error: "https_required", message: "Agent endpoint requires HTTPS when AGENT_REQUIRE_HTTPS=true." });
  return true;
}

function sanitizeUnsupportedMetricSeries(series: MetricSeries, availableMetrics: DeviceMetricOption[]) {
  const available = new Map(availableMetrics.map((item) => [item.key, item.available]));
  let sanitized = series;
  if (available.get("temperatureSources") === false) {
    sanitized = {
      ...sanitized,
      temperatureSensors: []
    };
  }
  if (available.get("cpuTemperature") === false && !hasCpuTemperatureSeries(sanitized)) {
    sanitized = {
      ...sanitized,
      cpuTemperatureC: [],
      cpus: sanitized.cpus.map((cpu) => ({
        ...cpu,
        temperatureC: []
      }))
    };
  }
  return sanitized;
}

function hasMetricSeries(points: SamplePoint[] | undefined): boolean {
  return (points ?? []).some((point) => Number.isFinite(point.value) && point.value > 0);
}

function hasCpuTemperatureSeries(series: MetricSeries): boolean {
  return hasMetricSeries(series.cpuTemperatureC) || series.cpus.some((cpu) => hasMetricSeries(cpu.temperatureC));
}

function markSeriesBackedMetricAvailability(availableMetrics: DeviceMetricOption[], series: MetricSeries): DeviceMetricOption[] {
  const hasTemperatureSeries = series.temperatureSensors.some((sensor) => sensor.currentC.some((point) => point.value > 0));
  if (!hasCpuTemperatureSeries(series) && !hasTemperatureSeries) {
    return availableMetrics;
  }
  return availableMetrics.map((item) => {
    if (item.key === "cpuTemperature" && hasCpuTemperatureSeries(series)) return { ...item, available: true };
    if (item.key === "temperatureSources" && hasTemperatureSeries) return { ...item, available: true };
    return item;
  });
}

function alignMetricSeriesToWindow(series: MetricSeries, window: MetricWindow) {
  const bucketMs =
    window === "15m" || window === "1h" || window === "6h" || window === "24h" || window === "1d" ? 60_000 :
    window === "7d" || window === "1w" || window === "30d" || window === "1mo" || window === "90d" || window === "1y" ? 3_600_000 :
    0;
  if (!bucketMs) return series;

  return {
    ...series,
    cpuUsagePercent: alignSamplePoints(series.cpuUsagePercent, bucketMs),
    cpuFrequencyMHz: alignSamplePoints(series.cpuFrequencyMHz, bucketMs),
    cpuTemperatureC: alignSamplePoints(series.cpuTemperatureC, bucketMs),
    gpuUsagePercent: alignSamplePoints(series.gpuUsagePercent, bucketMs),
    gpuEncodePercent: alignSamplePoints(series.gpuEncodePercent, bucketMs),
    gpuDecodePercent: alignSamplePoints(series.gpuDecodePercent, bucketMs),
    gpuFrequencyMHz: alignSamplePoints(series.gpuFrequencyMHz, bucketMs),
    gpuMemoryUsagePercent: alignSamplePoints(series.gpuMemoryUsagePercent, bucketMs),
    gpuMemoryUsedBytes: alignSamplePoints(series.gpuMemoryUsedBytes, bucketMs),
    gpuTemperatureC: alignSamplePoints(series.gpuTemperatureC, bucketMs),
    memoryUsagePercent: alignSamplePoints(series.memoryUsagePercent, bucketMs),
    swapUsagePercent: alignSamplePoints(series.swapUsagePercent, bucketMs),
    memoryUsedBytes: alignSamplePoints(series.memoryUsedBytes, bucketMs),
    swapUsedBytes: alignSamplePoints(series.swapUsedBytes, bucketMs),
    memoryAvailableBytes: alignSamplePoints(series.memoryAvailableBytes, bucketMs),
    memoryCachedBytes: alignSamplePoints(series.memoryCachedBytes, bucketMs),
    memoryCommittedBytes: alignSamplePoints(series.memoryCommittedBytes, bucketMs),
    memoryCommitLimitBytes: alignSamplePoints(series.memoryCommitLimitBytes, bucketMs),
    systemProcessCount: alignSamplePoints(series.systemProcessCount, bucketMs),
    systemThreadCount: alignSamplePoints(series.systemThreadCount, bucketMs),
    systemHandleCount: alignSamplePoints(series.systemHandleCount, bucketMs),
    diskUsagePercent: alignSamplePoints(series.diskUsagePercent, bucketMs),
    diskUsedBytes: alignSamplePoints(series.diskUsedBytes, bucketMs),
    diskReadBytesPerSec: alignSamplePoints(series.diskReadBytesPerSec, bucketMs),
    diskWriteBytesPerSec: alignSamplePoints(series.diskWriteBytesPerSec, bucketMs),
    networkRxBytesPerSec: alignSamplePoints(series.networkRxBytesPerSec, bucketMs),
    networkTxBytesPerSec: alignSamplePoints(series.networkTxBytesPerSec, bucketMs),
    trafficRxBytes: alignSamplePoints(series.trafficRxBytes, bucketMs),
    trafficTxBytes: alignSamplePoints(series.trafficTxBytes, bucketMs),
    cpus: series.cpus.map((cpu) => ({
      ...cpu,
      usagePercent: alignSamplePoints(cpu.usagePercent, bucketMs),
      frequencyMHz: alignSamplePoints(cpu.frequencyMHz, bucketMs),
      temperatureC: alignSamplePoints(cpu.temperatureC, bucketMs)
    })),
    disks: series.disks.map((disk) => ({
      ...disk,
      totalBytes: alignSamplePoints(disk.totalBytes, bucketMs),
      usagePercent: alignSamplePoints(disk.usagePercent, bucketMs),
      activePercent: alignSamplePoints(disk.activePercent, bucketMs),
      usedBytes: alignSamplePoints(disk.usedBytes, bucketMs),
      readBytesPerSec: alignSamplePoints(disk.readBytesPerSec, bucketMs),
      writeBytesPerSec: alignSamplePoints(disk.writeBytesPerSec, bucketMs),
      temperatureC: alignSamplePoints(disk.temperatureC, bucketMs)
    })),
    storagePools: series.storagePools.map((pool) => ({
      ...pool,
      totalBytes: alignSamplePoints(pool.totalBytes, bucketMs),
      usedBytes: alignSamplePoints(pool.usedBytes, bucketMs),
      availableBytes: alignSamplePoints(pool.availableBytes, bucketMs),
      usagePercent: alignSamplePoints(pool.usagePercent, bucketMs)
    })),
    networks: series.networks.map((network) => ({
      ...network,
      rxBytesPerSec: alignSamplePoints(network.rxBytesPerSec, bucketMs),
      txBytesPerSec: alignSamplePoints(network.txBytesPerSec, bucketMs),
      trafficRxBytes: alignSamplePoints(network.trafficRxBytes, bucketMs),
      trafficTxBytes: alignSamplePoints(network.trafficTxBytes, bucketMs)
    })),
    gpus: series.gpus.map((gpu) => ({
      ...gpu,
      usagePercent: alignSamplePoints(gpu.usagePercent, bucketMs),
      encodePercent: alignSamplePoints(gpu.encodePercent, bucketMs),
      decodePercent: alignSamplePoints(gpu.decodePercent, bucketMs),
      frequencyMHz: alignSamplePoints(gpu.frequencyMHz, bucketMs),
      memoryUsagePercent: alignSamplePoints(gpu.memoryUsagePercent, bucketMs),
      memoryUsedBytes: alignSamplePoints(gpu.memoryUsedBytes, bucketMs),
      temperatureC: alignSamplePoints(gpu.temperatureC, bucketMs)
    })),
    temperatureSensors: series.temperatureSensors.map((sensor) => ({
      ...sensor,
      currentC: alignSamplePoints(sensor.currentC, bucketMs)
    })),
    fans: series.fans.map((fan) => ({
      ...fan,
      rpm: alignSamplePoints(fan.rpm, bucketMs)
    }))
  };
}

function alignSamplePoints(points: Array<{ timestamp: string; value: number }>, bucketMs: number) {
  const deduped = new Map<number, { timestamp: string; value: number }>();
  for (const point of points) {
    const time = Date.parse(point.timestamp);
    if (!Number.isFinite(time)) continue;
    const alignedTime = Math.floor(time / bucketMs) * bucketMs;
    deduped.set(alignedTime, {
      timestamp: new Date(alignedTime).toISOString(),
      value: point.value
    });
  }
  return [...deduped.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, point]) => point);
}

function filterSamplePointsSince(points: Array<{ timestamp: string; value: number }>, sinceMs: number) {
  if (!points.length) return points;
  return points.filter((point) => {
    const ts = Date.parse(point.timestamp);
    return Number.isFinite(ts) && ts > sinceMs;
  });
}

function filterMetricSeriesSince(series: MetricSeries, sinceMs: number): MetricSeries {
  return {
    ...series,
    cpuUsagePercent: filterSamplePointsSince(series.cpuUsagePercent, sinceMs),
    cpuFrequencyMHz: filterSamplePointsSince(series.cpuFrequencyMHz, sinceMs),
    cpuTemperatureC: filterSamplePointsSince(series.cpuTemperatureC, sinceMs),
    gpuUsagePercent: filterSamplePointsSince(series.gpuUsagePercent, sinceMs),
    gpuEncodePercent: filterSamplePointsSince(series.gpuEncodePercent, sinceMs),
    gpuDecodePercent: filterSamplePointsSince(series.gpuDecodePercent, sinceMs),
    gpuFrequencyMHz: filterSamplePointsSince(series.gpuFrequencyMHz, sinceMs),
    gpuMemoryUsagePercent: filterSamplePointsSince(series.gpuMemoryUsagePercent, sinceMs),
    gpuMemoryUsedBytes: filterSamplePointsSince(series.gpuMemoryUsedBytes, sinceMs),
    gpuTemperatureC: filterSamplePointsSince(series.gpuTemperatureC, sinceMs),
    memoryUsagePercent: filterSamplePointsSince(series.memoryUsagePercent, sinceMs),
    swapUsagePercent: filterSamplePointsSince(series.swapUsagePercent, sinceMs),
    memoryUsedBytes: filterSamplePointsSince(series.memoryUsedBytes, sinceMs),
    swapUsedBytes: filterSamplePointsSince(series.swapUsedBytes, sinceMs),
    memoryAvailableBytes: filterSamplePointsSince(series.memoryAvailableBytes, sinceMs),
    memoryCachedBytes: filterSamplePointsSince(series.memoryCachedBytes, sinceMs),
    memoryCommittedBytes: filterSamplePointsSince(series.memoryCommittedBytes, sinceMs),
    memoryCommitLimitBytes: filterSamplePointsSince(series.memoryCommitLimitBytes, sinceMs),
    systemProcessCount: filterSamplePointsSince(series.systemProcessCount, sinceMs),
    systemThreadCount: filterSamplePointsSince(series.systemThreadCount, sinceMs),
    systemHandleCount: filterSamplePointsSince(series.systemHandleCount, sinceMs),
    diskUsagePercent: filterSamplePointsSince(series.diskUsagePercent, sinceMs),
    diskUsedBytes: filterSamplePointsSince(series.diskUsedBytes, sinceMs),
    diskReadBytesPerSec: filterSamplePointsSince(series.diskReadBytesPerSec, sinceMs),
    diskWriteBytesPerSec: filterSamplePointsSince(series.diskWriteBytesPerSec, sinceMs),
    networkRxBytesPerSec: filterSamplePointsSince(series.networkRxBytesPerSec, sinceMs),
    networkTxBytesPerSec: filterSamplePointsSince(series.networkTxBytesPerSec, sinceMs),
    trafficRxBytes: filterSamplePointsSince(series.trafficRxBytes, sinceMs),
    trafficTxBytes: filterSamplePointsSince(series.trafficTxBytes, sinceMs),
    cpus: series.cpus.map((cpu) => ({
      ...cpu,
      usagePercent: filterSamplePointsSince(cpu.usagePercent, sinceMs),
      frequencyMHz: filterSamplePointsSince(cpu.frequencyMHz, sinceMs),
      temperatureC: filterSamplePointsSince(cpu.temperatureC, sinceMs)
    })),
    disks: series.disks.map((disk) => ({
      ...disk,
      totalBytes: filterSamplePointsSince(disk.totalBytes, sinceMs),
      usagePercent: filterSamplePointsSince(disk.usagePercent, sinceMs),
      activePercent: filterSamplePointsSince(disk.activePercent, sinceMs),
      usedBytes: filterSamplePointsSince(disk.usedBytes, sinceMs),
      readBytesPerSec: filterSamplePointsSince(disk.readBytesPerSec, sinceMs),
      writeBytesPerSec: filterSamplePointsSince(disk.writeBytesPerSec, sinceMs),
      temperatureC: filterSamplePointsSince(disk.temperatureC, sinceMs)
    })),
    storagePools: series.storagePools.map((pool) => ({
      ...pool,
      totalBytes: filterSamplePointsSince(pool.totalBytes, sinceMs),
      usedBytes: filterSamplePointsSince(pool.usedBytes, sinceMs),
      availableBytes: filterSamplePointsSince(pool.availableBytes, sinceMs),
      usagePercent: filterSamplePointsSince(pool.usagePercent, sinceMs)
    })),
    networks: series.networks.map((network) => ({
      ...network,
      rxBytesPerSec: filterSamplePointsSince(network.rxBytesPerSec, sinceMs),
      txBytesPerSec: filterSamplePointsSince(network.txBytesPerSec, sinceMs),
      trafficRxBytes: filterSamplePointsSince(network.trafficRxBytes, sinceMs),
      trafficTxBytes: filterSamplePointsSince(network.trafficTxBytes, sinceMs)
    })),
    gpus: series.gpus.map((gpu) => ({
      ...gpu,
      usagePercent: filterSamplePointsSince(gpu.usagePercent, sinceMs),
      encodePercent: filterSamplePointsSince(gpu.encodePercent, sinceMs),
      decodePercent: filterSamplePointsSince(gpu.decodePercent, sinceMs),
      frequencyMHz: filterSamplePointsSince(gpu.frequencyMHz, sinceMs),
      memoryUsagePercent: filterSamplePointsSince(gpu.memoryUsagePercent, sinceMs),
      memoryUsedBytes: filterSamplePointsSince(gpu.memoryUsedBytes, sinceMs),
      temperatureC: filterSamplePointsSince(gpu.temperatureC, sinceMs)
    })),
    temperatureSensors: series.temperatureSensors.map((sensor) => ({
      ...sensor,
      currentC: filterSamplePointsSince(sensor.currentC, sinceMs)
    })),
    fans: series.fans.map((fan) => ({
      ...fan,
      rpm: filterSamplePointsSince(fan.rpm, sinceMs)
    }))
  };
}

function setSession(reply: FastifyReply, session: SessionValue) {
  const expiresAt = Date.parse(session.expiresAt);
  if (!Number.isFinite(expiresAt)) return;
  reply.setCookie("dsc_session", Buffer.from(JSON.stringify(session)).toString("base64url"), {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: env.SESSION_COOKIE_SECURE,
    maxAge: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)),
    expires: new Date(expiresAt),
    signed: true
  });
}

function refreshSession(reply: FastifyReply, session: SessionValue): SessionValue {
  const renewed = renewSession(session);
  if (renewed) setSession(reply, renewed);
  return renewed ?? session;
}

export function getSession(request: FastifyRequest): SessionValue | null {
  const raw = request.cookies.dsc_session;
  if (!raw) return null;
  try {
    const unsigned = request.unsignCookie(raw);
    if (!unsigned.valid) return null;
    return parseSessionValue(unsigned.value, env.ACCESS_KEY);
  } catch {
    return null;
  }
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
  const session = getSession(request);
  if (!session) return reply.code(401).send({ error: "unauthorized" });
  refreshSession(reply, session);
}

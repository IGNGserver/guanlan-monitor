import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import type Redis from "ioredis";
import type { Pool } from "mysql2/promise";
import type { AlertChangedEvent, DeviceRealtimeEvent } from "@dsc/shared";
import { env, redisNamespace } from "../config.js";
import { safeEqual } from "../auth.js";
import { getSession } from "../routes.js";
import { nonOverlappingTask } from "../lifecycle.js";
import type { Repositories } from "../types.js";
import { toSummary } from "../utils.js";
import { AlertStore } from "./store.js";
import { Quotas } from "./limits.js";
import { registerAlerts } from "./routes.js";
import { evaluate, poll, prune, scan } from "./worker.js";
import type { Options } from "./model.js";

export async function startAlerts(app: FastifyInstance, pool: Pool | null, redis: Redis | null, repos: Repositories,
  origins: Set<string>, emit: (e: AlertChangedEvent) => void) {
  if (!env.DSC_ALERTS_ENABLED) return null;
  const options: Options = {
    ingest: env.DSC_ALERT_INGEST_ENABLED, notifications: env.DSC_NOTIFICATIONS_ENABLED, https: env.DSC_ALERT_REQUIRE_HTTPS,
    pepper: env.DSC_ALERT_KEY_PEPPER ?? "", encryptionKey: env.DSC_NOTIFICATION_ENCRYPTION_KEY ?? "",
    maxEventBytes: env.DSC_ALERT_MAX_EVENT_BYTES, maxBatchBytes: env.DSC_ALERT_MAX_BATCH_BYTES, maxBatchItems: env.DSC_ALERT_BATCH_MAX_ITEMS,
    receiptSeconds: env.DSC_ALERT_IDEMPOTENCY_TTL_SECONDS, pollMs: env.DSC_NOTIFICATION_WORKER_POLL_MS,
    scanSeconds: env.DSC_ALERT_EXPIRY_SCAN_SECONDS, concurrency: env.DSC_NOTIFICATION_WORKER_CONCURRENCY,
    attempts: env.DSC_NOTIFICATION_MAX_ATTEMPTS, timeoutMs: env.DSC_NOTIFICATION_HTTP_TIMEOUT_MS
  };
  const store = new AlertStore(pool, resolve("data", "alerts.json"), emit);
  try {
    if ((options.ingest && !options.pepper) || (options.notifications && !options.encryptionKey)
      || (options.pepper && (options.pepper.length < 32 || [env.ACCESS_KEY, env.SESSION_SECRET, options.encryptionKey].includes(options.pepper)))
      || (options.encryptionKey && (!/^[A-Za-z0-9+/]{43}=$/.test(options.encryptionKey)
        || [env.ACCESS_KEY, env.SESSION_SECRET].includes(options.encryptionKey)))) throw new Error("invalid_alert_configuration");
    await store.init();
  } catch {
    app.log.error("Alerts disabled. Check alert key configuration, database schema and local snapshot.");
    return null;
  }
  const metrics = { accepted: 0, replayed: 0, rejected: 0, taskFailures: 0, lastScanAt: null as string | null };
  await registerAlerts(app, {
    options, store, origins, quotas: new Quotas(redis, redisNamespace), secret: env.SESSION_SECRET,
    session: req => getSession(req)?.issuedAt ?? null, reauth: value => safeEqual(env.ACCESS_KEY, value),
    deviceExists: async id => !!await repos.devices.getOpenDevice(id), metrics
  });

  const pending = new Map<string, DeviceRealtimeEvent>();
  const timers: ReturnType<typeof setInterval>[] = [];
  const drains: (() => Promise<void>)[] = [];
  function schedule(name: string, ms: number, operation: () => Promise<void>) {
    const task = nonOverlappingTask(operation, () => {
      metrics.taskFailures++;
      app.log.warn({ task: name }, "alert task failed");
    });
    const run = () => { void task().catch(() => { }); };
    timers.push(setInterval(run, ms).unref());
    drains.push(task.drain);
    run();
  }
  schedule("outbox", options.pollMs, () => poll(store, options));
  schedule("expiry", options.scanSeconds * 1000, async () => {
    const now = new Date().toISOString();
    await store.run(tx => scan(tx, options, now));
    metrics.lastScanAt = now;
  });
  schedule("retention", 3600000, () => store.run(tx => prune(tx, new Date().toISOString())));
  // Keep rule evaluation off the metrics write path. Reconcile on startup,
  // rule changes and periodically so a lost update cannot mask a recovery.
  let previous = "";
  let nextSync = 0;
  schedule("thresholds", 2000, async () => {
    const rules = await store.run(async tx => tx.settings.rules.filter(r => r.enabled));
    if (!rules.length) { pending.clear(); previous = ""; return; }
    const revision = JSON.stringify(rules);
    if (previous !== revision || Date.now() >= nextSync) {
      for (const state of await repos.realtime.listDevices()) {
        const deviceId = state.identity.deviceId;
        if (!pending.has(deviceId)) pending.set(deviceId, { deviceId, summary: toSummary(state) });
      }
      previous = revision;
      nextSync = Date.now() + 300000;
    }
    for (const [id, event] of [...pending].slice(0, 256)) {
      pending.delete(id);
      if (event.removed) continue;
      const cpuTemperatureC = rules.some(r => r.metric === "cpuTemperatureC")
        ? (await repos.realtime.getDevice(id))?.latest.cpuTemperatureC : undefined;
      await store.run(tx => evaluate(tx, options, { ...event.summary, cpuTemperatureC }, tx.settings.rules, new Date().toISOString()));
    }
  });
  return {
    device(event: DeviceRealtimeEvent) { if (pending.size < 10000 || pending.has(event.deviceId)) pending.set(event.deviceId, event); },
    async stop() {
      timers.forEach(clearInterval);
      await Promise.allSettled(drains.map(drain => drain()));
    }
  };
}

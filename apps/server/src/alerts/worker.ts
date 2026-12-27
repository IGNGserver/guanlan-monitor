import { randomUUID } from "node:crypto";
import type { DeviceSummary } from "@dsc/shared";
import { after, internalId, sha, sourceSchema, type Options, type Rule } from "./model.js";
import { clearAck, close, control, detail, fingerprint, ingest, record } from "./engine.js";
import { decide, muted, pending, stateKey } from "./policy.js";
import { sendNotification } from "./providers.js";
import { AlertStore, due, eq, since, type Transaction } from "./store.js";

const backoff = [30, 120, 600, 1800, 7200];
const timestamp = () => new Date().toISOString();
export async function deliver(store: AlertStore, options: Options, id: string, send = sendNotification, clock = timestamp) {
  const claimed = await store.run(async tx => {
    const d = await tx.get("deliveries", id);
    const now = clock();
    if (!d || !pending(d) || d.nextAttemptAt > now) return;
    const i = await tx.get("incidents", d.incidentId);
    const source = await tx.get("sources", d.sourceId);
    const channel = await tx.get("channels", d.channelId);
    const decision = i && source && await decide(tx, i, source, d.event, now, options.notifications, d.bypass, d);
    d.updatedAt = now;
    if (!channel || !i || !source || !decision || decision.decision === "suppressed" ||
      (i.expiresAt && i.expiresAt <= now)) {
      return tx.put("deliveries", id, { ...d, status: "cancelled" });
    }
    if (decision.nextAttemptAt) return tx.put("deliveries", id, { ...d, status: "deferred", nextAttemptAt: decision.nextAttemptAt });
    if (d.attempts >= options.attempts || after(d.createdAt, 86400) < now) {
      tx.dead++;
      return tx.put("deliveries", id, { ...d, status: "dead" });
    }
    if (d.attempts) tx.retries++;
    d.status = "sending";
    d.lease = randomUUID();
    d.nextAttemptAt = after(now, 30 + Math.ceil(options.timeoutMs / 1000));
    d.attempts++;
    await tx.put("deliveries", id, d);
    const attempt = { id: d.lease, deliveryId: id, code: "started", at: now, channelId: d.channelId, sourceId: d.sourceId };
    await tx.put("attempts", attempt.id, attempt, true);
    return { attempt, channel, payload: { deliveryId: id, event: d.event, timestamp: now, sourceName: source.displayName, incident: detail(i) } };
  });
  if (!claimed) return;
  const { attempt, channel, payload } = claimed;
  const start = performance.now();
  const result = await send(channel, payload, options.encryptionKey, options.timeoutMs)
    .finally(() => store.metrics.delivery.observe(start));
  await store.run(async tx => {
    const d = await tx.get("deliveries", id);
    if (!d || d.lease !== attempt.id || d.status !== "sending") return;
    const now = clock();
    await tx.put("attempts", attempt.id, { ...attempt, code: result.code });
    d.lease = undefined;
    d.updatedAt = now;
    if (result.ok) {
      d.status = "delivered";
      const key = stateKey(d.incidentId, d.channelId);
      const state = await tx.get("state", key);
      const repeats = state && "repeats" in state ? state.repeats : 0;
      await tx.put("state", key, { deliveredAt: now, repeats: repeats + Number(d.event === "repeat") });
    } else if (result.retryable && d.attempts < options.attempts) {
      d.status = "queued";
      const delay = backoff[Math.min(backoff.length - 1, d.attempts - 1)] * (1 + Math.random() * 0.2);
      d.nextAttemptAt = after(now, Math.max(delay, Math.min(7200, (result.retryAfterMs ?? 0) / 1000)));
    } else {
      d.status = "dead";
      tx.dead++;
    }
    await tx.put("deliveries", id, d);
  });
}

export async function poll(store: AlertStore, options: Options) {
  // Drain disabled work as cancelled so a later restart cannot send stale alerts.
  const jobs = await store.run(async tx => {
    const result = [];
    for (const status of ["sending", "queued", "deferred"]) {
      result.push(...await tx.list("deliveries", [eq("status", status), due("nextAttemptAt", timestamp())], options.concurrency));
    }
    return result.sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt)).slice(0, options.concurrency);
  });
  const counts = new Map<string, number>();
  const selected = jobs.filter(job => {
    const count = counts.get(job.channelId) ?? 0;
    counts.set(job.channelId, count + 1);
    return count < 2;
  });
  const results = await Promise.allSettled(selected.map(d => deliver(store, options, d.id)));
  if (results.some(r => r.status === "rejected")) throw new Error("alert_worker_failed");
}

export async function scan(tx: Transaction, options: Options, now: string) {
  const active = await tx.list("incidents", [eq("status", "firing")]);
  const silences = await tx.list("silences", [since("endsAt", now)]);
  for (const i of active) {
    const expired = i.expiresAt && i.expiresAt <= now;
    const repeat = i.notificationIntent.notify && i.notificationIntent.notifyOn.includes("repeat");
    if (expired || repeat) {
      const source = await tx.get("sources", i.sourceId);
      if (!source) continue;
      if (expired) {
        await close(tx, i, source, now, options.notifications, "expired");
        continue;
      }
      i.revision++;
      const decision = await decide(tx, i, source, "repeat", now, options.notifications);
      if (decision.queuedCount || decision.deferredCount) await record(tx, i, "repeat", "system", now, decision);
      else i.revision--;
    }
    if (i.acknowledgedUntil && i.acknowledgedUntil <= now) {
      clearAck(i);
      await control(tx, i, "ack_expired", now, "system");
    }
    const silenced = muted(i, silences, now);
    if (i.silenced !== silenced) {
      i.silenced = silenced;
      await control(tx, i, silenced ? "silenced" : "unsilenced", now, "system");
    }
  }
}

export async function prune(tx: Transaction, now: string) {
  const days = (days: number) => after(now, -86400 * days);
  await tx.purge("receipts", "expiresAt", now);
  await tx.purge("silences", "endsAt", days(30));
  await tx.purge("events", "receivedAt", days(7), true);
  await tx.purge("events", "receivedAt", days(90));
  await tx.purge("attempts", "at", days(30));
  await tx.purge("audit", "at", days(180));
  for (const status of ["dead", "delivered", "cancelled"]) {
    for (const job of await tx.list("deliveries", [eq("status", status), due("updatedAt", days(status === "dead" ? 90 : 30))], 200))
      await tx.remove("deliveries", job.id);
  }
  for (const status of ["expired", "resolved"]) {
    for (const i of await tx.list("incidents", [eq("status", status), due("lastChangedAt", days(180))], 100)) {
      if ((await tx.list("deliveries", [eq("incidentId", i.incidentId)])).some(pending)) continue;
      await tx.remove("incidents", i.incidentId);
      for (const c of await tx.list("channels")) await tx.remove("state", stateKey(i.incidentId, c.id));
    }
  }
}

export type DeviceSample = Pick<DeviceSummary, "deviceId" | "status" | "cpuUsagePercent" | "memoryUsagePercent" | "diskUsagePercent" | "unavailableMetrics"> &
{ cpuTemperatureC?: number | null; };
const metricKeys = {
  cpuUsagePercent: "cpuUsage", memoryUsagePercent: "memoryUsage", diskUsagePercent: "diskUsage",
  cpuTemperatureC: "cpuTemperature"
} as const;

export async function evaluate(tx: Transaction, options: Options, sample: DeviceSample, rules: Rule[], now: string) {
  for (const rule of rules) {
    if (!rule.enabled || (rule.deviceId && sample.deviceId !== rule.deviceId)) continue;
    const metric = rule.metric;
    if (metric !== "offline" && (sample.status !== "online" || sample.unavailableMetrics?.includes(metricKeys[metric]))) continue;
    const value = metric === "offline" ? Number(sample.status === "offline") : sample[metric];
    if (value == null || !Number.isFinite(value)) continue;
    const input = {
      action: "fire" as const, fingerprint: sha(JSON.stringify([rule.id, sample.deviceId])), key: rule.id,
      eventId: randomUUID(), service: "device", deviceId: sample.deviceId, title: rule.name, severity: rule.severity,
      notify: rule.notify, routeTags: rule.routeTags, labels: { metric }, annotations: { value: String(value), threshold: String(rule.threshold) }
    };
    const identity = await tx.get("identities", fingerprint(internalId, input));
    const incident = identity && await tx.get("incidents", identity.lastIncidentId);
    const firing = incident?.status === "firing";
    const trigger = metric === "offline" ? value === 1 : value >= rule.threshold;
    if (!trigger && (!firing || (metric !== "offline" && value > (rule.recoveryThreshold ?? rule.threshold)))) continue;
    if (trigger && firing && rule.notify === incident.notificationIntent.notify && rule.severity === incident.severity &&
      rule.name === incident.title && rule.routeTags.join() === incident.notificationIntent.routeTags.join()) continue;
    let source = await tx.get("sources", internalId);
    if (!source) {
      source = { id: internalId, createdAt: now, ...sourceSchema.parse({ slug: "guanlan-device", displayName: "设备阈值", maxSeverity: "emergency" }) };
      await tx.put("sources", internalId, source, true);
    }
    await ingest(tx, options, source, trigger ? input : {
      eventId: input.eventId, action: "resolve", incidentId: incident!.incidentId, notify: rule.notify, resolution: "指标恢复"
    }, randomUUID(), now);
  }
}

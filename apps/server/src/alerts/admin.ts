import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AlertIncident } from "@dsc/shared";
import {
  AlertError, check, internalId, issue, keySchema, notice, rank, routeSchema, ruleSchema, sourceSchema,
  type Channel, type Key, type Options
} from "./model.js";
import { providerKinds, sealConfig } from "./providers.js";
import { cancelPending, decide, muted, pending } from "./policy.js";
import { close, control, find } from "./engine.js";
import { eq, since, type Transaction } from "./store.js";

const publicKey = ({ digest, ...key }: Key) => key;
const publicChannel = ({ sealed, ...channel }: Channel) => ({ ...channel, configured: !!sealed });
const channelSchema = z.strictObject({
  kind: z.enum(providerKinds), name: z.string().trim().min(1).max(128), enabled: z.boolean().default(true), config: z.unknown().optional()
});
const settingSchema = z.strictObject({ ingestEnabled: z.boolean().optional(), notificationsEnabled: z.boolean().optional() });

export async function audit(tx: Transaction, action: string, target: string, at: string) {
  const id = randomUUID();
  await tx.put("audit", id, { id, action, target, at }, true);
}

export function testIncident(now: string): AlertIncident {
  return {
    incidentId: randomUUID(), sourceId: internalId, key: null, deviceId: null, service: "guanlan", environment: "test",
    title: "观澜通知测试", description: "渠道连接测试", status: "firing", severity: "info", occurrenceCount: 1,
    firstFiredAt: now, lastSeenAt: now, lastChangedAt: now, expiresAt: null, resolvedAt: null, resolution: null, resolutionReason: null,
    acknowledged: false, acknowledgedAt: null, acknowledgedUntil: null, ackComment: null, silenced: false, revision: 1,
    notificationIntent: { notify: true, notifyOn: ["firing"], routeTags: [] }, labels: {}, annotations: {}, links: []
  };
}

export async function manage(tx: Transaction, method: string, path: string, id: string, body: unknown,
  now: string, options: Options) {
  const read = method === "GET";
  const target = id || randomUUID();
  if (!read) await audit(tx, method + " " + path, target, now);
  if (path === "/summary") {
    const items = await tx.list("incidents", [eq("status", "firing")]);
    const rules = await tx.list("silences", [since("endsAt", now)]);
    return {
      active: items.length, unacknowledged: items.filter(i => !i.acknowledged).length,
      critical: items.filter(i => rank(i.severity) >= 3).length, silenced: items.filter(i => muted(i, rules, now)).length
    };
  }
  if (path === "/settings") {
    if (!read) {
      Object.assign(tx.settings, settingSchema.parse(body));
      await tx.put("state", "settings", tx.settings);
    }
    return { notificationsEnabled: tx.settings.notificationsEnabled, ingestEnabled: tx.settings.ingestEnabled };
  }
  if (path === "/sources/:id/keys" || path.startsWith("/keys/")) {
    const old = path.startsWith("/keys/") ? await tx.get("keys", id) : null;
    if (path.startsWith("/keys/")) check(old, 404, "key_not_found");
    const sourceId = old?.sourceId ?? id;
    check(await tx.get("sources", sourceId), 404, "source_not_found");
    if (read) return { items: (await tx.list("keys", [eq("sourceId", sourceId)])).map(publicKey) };
    if (old) {
      check(!old.revokedAt, 409, "key_revoked");
      await tx.put("keys", id, { ...old, revokedAt: now });
      if (path.endsWith("/revoke")) return { ok: true };
    }
    const data = old ? { name: old.name, scopes: old.scopes, expiresAt: old.expiresAt, restrictions: old.restrictions } : keySchema.parse(body);
    const { key, token } = issue(sourceId, data, options.pepper, now);
    await tx.put("keys", key.id, key, true);
    return { key: publicKey(key), token };
  }
  if (path.startsWith("/sources")) {
    const old = id ? await tx.get("sources", id) : null;
    if (id) check(old, 404, "source_not_found");
    if (read) return old ?? { items: await tx.list("sources") };
    check(id !== internalId, 403, "internal_source");
    const data = path.endsWith("/disable") && old ? { ...old, enabled: false } : sourceSchema.parse(body);
    check(data.slug !== "guanlan-device" && (!old || old.slug === data.slug)
      && !(await tx.list("sources", [eq("slug", data.slug)])).some(s => s.id !== id), 409, "source_conflict");
    const source = { ...data, id: target, createdAt: old?.createdAt ?? now };
    await tx.put("sources", target, source, !old);
    return source;
  }
  if (path.startsWith("/channels")) {
    const old = id ? await tx.get("channels", id) : null;
    if (id) check(old, 404, "channel_not_found");
    if (read) return old ? publicChannel(old) : { items: (await tx.list("channels")).map(publicChannel) };
    const input = channelSchema.parse(body);
    let sealed: string;
    if (input.config === undefined && old?.kind === input.kind) sealed = old.sealed;
    else {
      check(options.encryptionKey, 503, "encryption_key_required");
      try { sealed = sealConfig(input.kind, input.config, options.encryptionKey); }
      catch { throw new AlertError(422, "invalid_channel_config"); }
    }
    const channel = { id: target, kind: input.kind, name: input.name, enabled: input.enabled, sealed, version: (old?.version ?? 0) + 1 };
    await tx.put("channels", target, channel, !old);
    return publicChannel(channel);
  }
  if (path === "/routes/preview") {
    const query = z.strictObject({ incidentId: z.uuid(), event: notice.default("firing") }).parse(body);
    const i = await find(tx, query.incidentId, now);
    const source = await tx.get("sources", i.sourceId);
    check(source, 404);
    return decide(tx, i, source, query.event, now, options.notifications, false, "preview");
  }
  if (path.startsWith("/routes")) {
    const old = id ? await tx.get("routes", id) : null;
    if (id) check(old, 404, "route_not_found");
    if (read) return old ?? { items: await tx.list("routes") };
    const route = { ...routeSchema.parse(body), id: target };
    for (const channel of route.channels) check(await tx.get("channels", channel), 422, "channel_not_found");
    await tx.put("routes", target, route, !old);
    return route;
  }
  if (path.startsWith("/rules")) {
    if (read) return { items: tx.settings.rules };
    const rule = { ...ruleSchema.parse(body), id: target };
    const others = tx.settings.rules.filter(r => r.id !== id);
    check(!id || others.length < tx.settings.rules.length, 404, "rule_not_found");
    check(others.length < 128);
    const old = tx.settings.rules.find(r => r.id === id);
    if (old && (!rule.enabled || old.metric !== rule.metric || old.deviceId !== rule.deviceId || !rule.notify)) {
      const source = await tx.get("sources", internalId);
      if (source) {
        const active = await tx.list("incidents", [eq("sourceId", internalId), eq("status", "firing")]);
        for (const i of active.filter(item => item.key === id)) {
          if (!rule.enabled || old.metric !== rule.metric || old.deviceId !== rule.deviceId) {
            await close(tx, i, source, now, false, "manual", "设备规则已停用或更改监测范围");
          } else if (i.notificationIntent.notify) {
            i.notificationIntent.notify = false;
            await cancelPending(tx, i, now);
            await control(tx, i, "updated", now, "console");
          }
        }
      }
    }
    tx.settings.rules = [...others, rule];
    await tx.put("state", "settings", tx.settings);
    return rule;
  }
  if (path === "/audit") return { items: (await tx.list("audit")).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200) };
  if (path === "/silences") return { items: (await tx.list("silences", [since("endsAt", now)])).map(s => ({ ...s, silenceId: s.id })) };
  if (path === "/deliveries" || path === "/health") {
    const rows = await tx.list("deliveries");
    if (path === "/health") {
      const jobs = rows.filter(pending);
      return {
        pending: jobs.length, dead: rows.filter(d => d.status === "dead").length,
        delivered: rows.filter(d => d.status === "delivered").length, oldestPendingAt: jobs.map(d => d.createdAt).sort()[0] ?? null,
        active: (await tx.list("incidents", [eq("status", "firing")])).length
      };
    }
    return { items: rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 200) };
  }
  const job = await tx.get("deliveries", id);
  check(job, 404, "delivery_not_found");
  if (read) return { ...job, history: await tx.list("attempts", [eq("deliveryId", id)]) };
  check(job.status === "dead", 409, "not_dead");
  const channel = await tx.get("channels", job.channelId);
  check(channel?.enabled && channel.version === job.channelVersion, 409, "channel_changed");
  job.status = "queued";
  job.updatedAt = job.nextAttemptAt = job.createdAt = now;
  job.attempts = 0;
  await tx.put("deliveries", id, job);
  return job;
}

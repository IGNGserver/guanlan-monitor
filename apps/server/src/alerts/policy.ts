import { randomUUID } from "node:crypto";
import type { AlertDecision, AlertIncident, NotificationEvent } from "@dsc/shared";
import { after, internalId, rank, visible, type Delivery, type Incident, type Route, type Silence, type Source } from "./model.js";
import { eq, since, type Transaction } from "./store.js";

export function muted(i: AlertIncident, rules: Silence[], now: string) {
  return rules.some(s => s.startsAt <= now && now < s.endsAt && (!s.sourceId || i.sourceId === s.sourceId)
    && (!s.service || s.service === i.service) && (!s.environment || s.environment === i.environment)
    && (!s.deviceId || s.deviceId === i.deviceId) && (!s.incidentId || s.incidentId === i.incidentId));
}
export function quietAt(q: NonNullable<Route["quietHours"]>, now: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: q.timezone, weekday: "short", hour: "2-digit",
    minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(now));
  const part = (key: string) => parts.find(x => x.type === key)!.value;
  const day = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(part("weekday"));
  const time = part("hour") + ":" + part("minute");
  if (q.start < q.end) return q.days.includes(day) && time >= q.start && time < q.end;
  return (time >= q.start && q.days.includes(day)) || (time < q.end && q.days.includes(day === 1 ? 7 : day - 1));
}

function matching(routes: Route[], source: Source, i: AlertIncident, event: NotificationEvent) {
  const result = new Map<string, Route>();
  const tags = i.notificationIntent.routeTags;
  for (const route of routes.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))) {
    const m = route.match;
    if (!route.enabled || !route.notifyOn.includes(event)
      || (tags.length && (!route.routeTag || !tags.includes(route.routeTag)))
      || (m.sources && !m.sources.includes(source.slug) && !m.sources.includes(source.id))
      || (m.services && !m.services.includes(i.service)) || (m.environments && !m.environments.includes(i.environment))
      || (m.minSeverity && rank(i.severity) < rank(m.minSeverity))
      || Object.entries(m.labels ?? {}).some(([k, v]) => i.labels[k] !== v)) continue;
    for (const channel of route.channels) if (!result.has(channel)) result.set(channel, route);
    if (!route.continueMatching) break;
  }
  return result;
}

export const pending = (d: Delivery) => ["queued", "deferred", "sending"].includes(d.status);
export const stateKey = (i: string, c: string) => i + ":" + c;
export async function cancelPending(tx: Transaction, i: Incident, now: string) {
  for (const d of await tx.list("deliveries", [eq("incidentId", i.incidentId)])) {
    if (pending(d)) await tx.put("deliveries", d.id, { ...d, status: "cancelled", updatedAt: now });
  }
}

export function suppressed(requested: boolean, reason: string): AlertDecision {
  return { requested, decision: "suppressed", reason, queuedCount: 0, suppressedCount: 0, deferredCount: 0, nextAttemptAt: null };
}
export async function decide(tx: Transaction, i: Incident, source: Source, event: NotificationEvent | undefined,
  now: string, enabled: boolean, bypass = false, mode: "enqueue" | "preview" | Delivery = "enqueue"): Promise<AlertDecision> {
  const intent = i.notificationIntent;
  const skip = (reason: string) => suppressed(intent.notify, reason);
  if (!intent.notify) return skip("caller_disabled");
  if (!enabled || !tx.settings.notificationsEnabled) return skip("globally_disabled");
  if (!source.enabled) return skip("source_disabled");
  if (source.id !== internalId) {
    const key = i.requestingKey && await tx.get("keys", i.requestingKey);
    if (!key || key.revokedAt || (key.expiresAt && key.expiresAt <= now) ||
      !key.scopes.includes("notifications:request") || !visible({ source, key }, i) ||
      rank(i.severity) > rank(key.restrictions.maxSeverity ?? source.maxSeverity) ||
      rank(i.severity) > rank(source.maxSeverity)) return skip("source_restricted");
    if (intent.routeTags.some(tag => !key.scopes.includes("notifications:route") ||
      !source.allowedRouteTags.includes(tag) || (key.restrictions.routeTags && !key.restrictions.routeTags.includes(tag))))
      return skip("route_not_allowed");
  }
  if (!event || !intent.notifyOn.includes(event)) return skip("event_not_selected");
  const recovery = event === "resolved" || event === "expired";
  if (i.status !== (recovery ? event : "firing")) return skip("incident_closed");
  if (i.acknowledged && !recovery) return skip("acknowledged");
  if (muted(i, await tx.list("silences", [since("endsAt", now)]), now)) return skip("silenced");
  const routes = matching(await tx.list("routes"), source, i, event);
  if (!routes.size) return skip("no_matching_route");
  const existing = typeof mode === "object" ? mode : null;
  const jobs = await tx.list("deliveries", [eq("incidentId", i.incidentId)]);
  const result = skip("no_enabled_channel");
  for (const [channelId, r] of routes) {
    if (existing && (existing.channelId !== channelId || existing.routeId !== r.id)) continue;
    const channel = await tx.get("channels", channelId);
    if (!channel?.enabled || (existing && existing.channelVersion !== channel.version)) continue;
    const state = await tx.get("state", stateKey(i.incidentId, channelId));
    const last = state && "deliveredAt" in state ? state : null;
    const reject = (reason: string) => { result.reason = reason; result.suppressedCount++; };
    if (recovery && !last) { reject("no_prior_delivery"); continue; }
    if (event === "repeat" && (!r.repeatIntervalSeconds || !last || last.repeats >= r.maxRepeats
      || after(last.deliveredAt, r.repeatIntervalSeconds) > now)) { reject("repeat_interval"); continue; }
    if (!existing && jobs.some(d => d.channelId === channelId && pending(d))) { reject("already_queued"); continue; }
    const q = r.quietHours;
    let next = now;
    if (q?.enabled && (!q.bypassMinSeverity || rank(i.severity) < rank(q.bypassMinSeverity)) && quietAt(q, now)) {
      if (q.mode === "suppress") { reject("quiet_hours"); continue; }
      // Re-evaluate the wall clock on wake, including DST changes.
      next = after(now, 60);
      result.reason = "quiet_hours";
    }
    const cooldown = event === "severity_increased" ? Math.min(300, r.cooldownSeconds) : r.cooldownSeconds;
    if (!recovery && last && !(bypass && r.allowCooldownBypass) && after(last.deliveredAt, cooldown) > now) {
      next = [next, after(last.deliveredAt, cooldown)].sort()[1];
      result.reason = "cooldown";
    }
    if (existing) {
      const minute = since("at", after(now, -60));
      if ((await tx.list("attempts", [eq("channelId", channelId), minute], 30)).length >= 30 ||
        (await tx.list("attempts", [eq("sourceId", i.sourceId), minute], 60)).length >= 60) {
        next = after(now, 60);
        result.reason = "hard_rate_limit";
      }
    }
    const deferred = next > now;
    if (deferred) {
      result.deferredCount++;
      if (!result.nextAttemptAt || next < result.nextAttemptAt) result.nextAttemptAt = next;
    } else result.queuedCount++;
    if (mode === "enqueue") {
      const id = randomUUID();
      await tx.put("deliveries", id, {
        id, sourceId: source.id, incidentId: i.incidentId, channelId, channelVersion: channel.version,
        routeId: r.id, event, revision: i.revision, attempts: 0, status: deferred ? "deferred" : "queued",
        createdAt: now, nextAttemptAt: next, updatedAt: now, bypass
      }, true);
    }
  }
  if (result.queuedCount || result.deferredCount) {
    result.decision = (result.queuedCount && result.deferredCount) || result.suppressedCount ? "mixed"
      : result.queuedCount ? "queued" : "deferred";
    if (result.reason === "no_enabled_channel") result.reason = null;
  }
  return result;
}

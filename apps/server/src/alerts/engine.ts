import { randomUUID } from "node:crypto";
import type { AlertDecision, AlertIncident, AlertReceipt, AlertTimelineEvent, NotificationEvent } from "@dsc/shared";
import {
  after, check, defaultEvents, internalId, rank, scope, sha, visible,
  type Identity, type Incident, type Input, type Options, type Principal, type Source
} from "./model.js";
import { cancelPending, decide, muted, suppressed } from "./policy.js";
import { since, type Transaction } from "./store.js";

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}
export function fingerprint(sourceId: string, e: Input) {
  const identity = e.fingerprint ? ["explicit", e.fingerprint] : ["auto", e.service, e.environment ?? "default",
    e.deviceId ?? null, e.key, Object.entries(e.labels ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)];
  return sha(JSON.stringify(["v1", sourceId, ...identity]));
}
export const receiptId = (sourceId: string, eventId: string) => sha(JSON.stringify([sourceId, eventId]));

export async function find(tx: Transaction, id: string, now: string, p?: Principal) {
  const i = await tx.get("incidents", id);
  check(i && (!p || visible(p, i)), 404, "incident_not_found");
  i.silenced = muted(i, await tx.list("silences", [since("endsAt", now)]), now);
  return i;
}
export function detail({ identityId, generation, ttl, requestingKey, ...publicFields }: Incident): AlertIncident {
  return publicFields;
}

export function clearAck(i: Incident) {
  i.acknowledged = false;
  i.acknowledgedAt = i.acknowledgedUntil = i.ackComment = null;
}
export async function record(tx: Transaction, i: Incident, type: string, actorType: AlertTimelineEvent["actorType"],
  now: string, decision: AlertDecision, occurredAt = now, comment?: string) {
  const id = randomUUID();
  const { incidentId, revision, severity } = i;
  await tx.put("incidents", incidentId, i);
  await tx.put("events", id, {
    id, incidentId, revision, type, receivedAt: now, occurredAt, actorType, severity, comment,
    notification: { status: decision.decision, reason: decision.reason }
  }, true);
  tx.changes.push({ schemaVersion: 1, incidentId, revision, change: type, changedAt: now });
}
export async function control(tx: Transaction, i: Incident, type: string, now: string, actor: AlertTimelineEvent["actorType"],
  comment?: string) {
  i.revision++;
  i.lastChangedAt = now;
  if (i.acknowledged || i.silenced) await cancelPending(tx, i, now);
  await record(tx, i, type, actor, now, suppressed(false, "event_not_selected"), now, comment);
}
export async function close(tx: Transaction, i: Incident, source: Source, now: string, enabled: boolean,
  reason: "expired" | "manual" | "resolved", resolution?: string) {
  i.status = reason === "expired" ? "expired" : "resolved";
  i.resolvedAt = now;
  i.resolution = resolution ?? null;
  i.resolutionReason = reason;
  i.lastChangedAt = now;
  i.expiresAt = null;
  i.revision++;
  await cancelPending(tx, i, now);
  const decision = await decide(tx, i, source, i.status, now, enabled);
  await record(tx, i, i.status, reason === "manual" ? "console" : "system", now, decision, now, resolution);
}
function permissions(p: Principal, e: Input) {
  const { key, source } = p;
  scope(p, "alerts:write");
  if (e.notify || e.notifyOn || e.bypassCooldown || e.routeTags) scope(p, "notifications:request");
  if (e.bypassCooldown) scope(p, "notifications:bypass-cooldown");
  if (e.routeTags) {
    scope(p, "notifications:route");
    check(e.routeTags.every(t => source.allowedRouteTags.includes(t) &&
      (!key.restrictions.routeTags || key.restrictions.routeTags.includes(t))), 403, "route_not_allowed");
  }
  if (e.severity === "emergency") scope(p, "severity:emergency");
  if (e.severity) check(rank(e.severity) <= rank(source.maxSeverity) &&
    (!key.restrictions.maxSeverity || rank(e.severity) <= rank(key.restrictions.maxSeverity)), 403, "severity_not_allowed");
}

function fresh(source: Source, identity: Identity, e: Input, now: string): Incident {
  return {
    incidentId: identity.lastIncidentId, sourceId: source.id, identityId: identity.id, generation: identity.generation,
    service: identity.service, environment: identity.environment, deviceId: identity.deviceId, key: identity.key,
    severity: e.severity!, title: e.title!, labels: e.labels ?? {}, description: "", annotations: {}, links: [],
    notificationIntent: { notify: source.defaultNotify, notifyOn: defaultEvents(), routeTags: [] },
    status: "firing", firstFiredAt: now, lastChangedAt: now, lastSeenAt: now, expiresAt: null, resolvedAt: null,
    resolution: null, resolutionReason: null, acknowledged: false, acknowledgedAt: null, acknowledgedUntil: null,
    ackComment: null, silenced: false, occurrenceCount: 0, revision: 0
  };
}

export async function ingest(tx: Transaction, options: Options, source: Source, e: Input, requestId: string,
  now: string, key?: Principal["key"]): Promise<AlertReceipt> {
  const p = key && { source, key };
  if (p) permissions(p, e);
  else check(source.id === internalId, 403, "insufficient_scope");
  const receiptKey = receiptId(source.id, e.eventId);
  const hash = sha(canonical(e));
  const saved = await tx.get("receipts", receiptKey);
  if (saved && saved.expiresAt > now) {
    if (p) await find(tx, saved.receipt.incidentId, now, p);
    check(saved.hash === hash, 409, "idempotency_conflict");
    return { ...saved.receipt, idempotentReplay: true };
  }
  const exact = e.incidentId && await find(tx, e.incidentId, now, p);
  const id = exact ? exact.identityId : fingerprint(source.id, e);
  let identity = await tx.get("identities", id);
  let previous = exact || (identity && await tx.get("incidents", identity.lastIncidentId));
  if (p && previous) check(visible(p, previous), 404, "incident_not_found");
  if (identity) {
    check((!e.fingerprint || id === fingerprint(source.id, e))
      && (!e.service || identity.service === e.service) && (!e.environment || identity.environment === e.environment)
      && (!e.deviceId || identity.deviceId === e.deviceId) && (!e.key || identity.key === e.key)
      && (!e.labels || !previous || canonical(e.labels) === canonical(previous.labels)), 409, "fingerprint_identity_conflict");
    if (identity.sequence !== undefined) check(e.sequence !== undefined && e.sequence > identity.sequence, 409, "stale_event");
    if (e.action === "resolve" && !exact && identity.generation > 1 && e.sequence === undefined) check(false, 409, "ambiguous_incident");
  }
  if (e.expectedRevision !== undefined) check(previous?.revision === e.expectedRevision, 409, "revision_conflict");
  if (e.expiresAt) check(e.expiresAt > now);
  if (previous?.status === "firing" && previous.expiresAt && previous.expiresAt <= now && e.action === "fire")
    await close(tx, previous, source, now, options.notifications && e.notify !== false, "expired");
  const creating = e.action === "fire" && previous?.status !== "firing";
  if (creating) {
    if (p) {
      await tx.checkCapacity(source.id, source.limits.maxActiveIncidents);
      if (!identity) await tx.checkCapacity(source.id, 1000, after(now, -3600));
    }
    identity = {
      id, sourceId: source.id, generation: (identity?.generation ?? 0) + 1, lastIncidentId: randomUUID(),
      service: e.service!, environment: e.environment ?? "default", deviceId: e.deviceId ?? null, key: e.key ?? null,
      createdAt: identity?.createdAt ?? now
    };
    previous = fresh(source, identity, e, now);
    if (p) check(visible(p, previous), previous.deviceId ? 422 : 403, previous.deviceId ? "invalid_device_reference" : "service_not_allowed");
  }
  check(previous && identity, 404, "incident_not_found");
  const i = previous;
  let result: AlertReceipt["result"];
  let decision = suppressed(false, "incident_closed");
  if (i.status !== "firing") {
    check(i.status === "resolved" && e.action === "resolve", 409, "incident_closed");
    result = "already_resolved";
    if (e.notify === false && i.notificationIntent.notify) {
      i.notificationIntent.notify = false;
      i.requestingKey = undefined;
      i.lastChangedAt = now;
      i.revision++;
      await cancelPending(tx, i, now);
      decision = suppressed(false, "caller_disabled");
      await record(tx, i, "updated", key ? "source" : "system", now, decision);
    }
  } else {
    check(!i.expiresAt || i.expiresAt > now, 409, "incident_closed");
    const increased = !!e.severity && rank(e.severity) > rank(i.severity);
    if (increased || (i.acknowledgedUntil && i.acknowledgedUntil <= now)) clearAck(i);
    const intent = i.notificationIntent;
    const wasEnabled = intent.notify;
    if (e.action !== "heartbeat") {
      intent.notify = key && !key.scopes.includes("notifications:request") ? false : e.notify ?? intent.notify;
      i.requestingKey = intent.notify ? key?.id : undefined;
      intent.notifyOn = e.notifyOn ?? intent.notifyOn;
      intent.routeTags = e.routeTags ?? intent.routeTags;
    }
    i.title = e.title ?? i.title;
    i.description = e.description ?? i.description;
    i.severity = e.severity ?? i.severity;
    i.annotations = e.annotations ?? i.annotations;
    i.links = e.links ?? i.links;
    i.lastSeenAt = now;
    i.revision++;
    if (e.action !== "heartbeat") i.lastChangedAt = now;
    if (e.expiresAt) { i.ttl = undefined; i.expiresAt = e.expiresAt; }
    if (e.heartbeatTtlSeconds) i.ttl = e.heartbeatTtlSeconds;
    if (i.ttl && (e.heartbeatTtlSeconds || e.action === "heartbeat" || e.action === "fire")) i.expiresAt = after(now, i.ttl);
    let event: NotificationEvent | undefined;
    if (e.action === "resolve") {
      i.status = result = event = "resolved";
      i.resolvedAt = now;
      i.resolutionReason = "resolved";
      i.resolution = e.resolution ?? null;
      i.expiresAt = null;
    } else {
      if (e.action === "fire") i.occurrenceCount++;
      result = creating ? "created" : e.action === "fire" ? "merged" : e.action === "update" ? "updated" : "heartbeat";
      if (creating || (!wasEnabled && intent.notify)) event = "firing";
      else if (increased) event = "severity_increased";
    }
    if (!intent.notify || i.status !== "firing") await cancelPending(tx, i, now);
    decision = await decide(tx, i, source, event, now, options.notifications, e.bypassCooldown);
    const type = creating ? "fired" : increased ? "severity_changed" : result === "merged" ? "repeated" : result;
    await record(tx, i, type, key ? "source" : "system", now, decision, e.occurredAt, e.resolution);
    identity.sequence = e.sequence;
    await tx.put("identities", id, identity);
  }
  const receipt: AlertReceipt = {
    ok: true, requestId, eventId: e.eventId, receiptId: randomUUID(), incidentId: i.incidentId, result, status: i.status,
    severity: i.severity, revision: i.revision, occurrenceCount: i.occurrenceCount, acceptedAt: now,
    deduplicated: result === "merged" || result === "already_resolved", idempotentReplay: false, notification: decision
  };
  await tx.put("receipts", receiptKey, { hash, receipt, expiresAt: after(now, options.receiptSeconds) });
  return receipt;
}

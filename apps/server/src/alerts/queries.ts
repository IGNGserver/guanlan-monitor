import { randomUUID } from "node:crypto";
import { z } from "zod";
import { safeEqual } from "../auth.js";
import { canonical, clearAck, close, control, detail, find, receiptId } from "./engine.js";
import { after, check, mac, rank, scope, severity, time, visible, type Options, type Principal, type Silence } from "./model.js";
import { muted } from "./policy.js";
import { due, eq, since, type Transaction } from "./store.js";

const flag = z.enum(["true", "false"]).transform(s => s === "true").optional();
const filters = z.strictObject({
  status: z.enum(["firing", "expired", "resolved"]).optional(), severity: severity.optional(), minSeverity: severity.optional(),
  acknowledged: flag, silenced: flag, service: z.string().optional(), environment: z.string().optional(), deviceId: z.string().optional(),
  sourceId: z.uuid().optional(), from: time.optional(), to: time.optional(),
  label: z.union([z.string(), z.array(z.string()).max(32)]).optional(),
  cursor: z.string().max(512).optional(), limit: z.coerce.number().int().min(1).max(100).default(50)
});
export async function incidents(tx: Transaction, query: unknown, now: string, secret: string, p?: Principal) {
  const { cursor, limit, ...q } = filters.parse(query);
  const sourceId = p ? p.source.id : q.sourceId;
  const clauses = [];
  if (sourceId) clauses.push(eq("sourceId", sourceId));
  if (q.status) clauses.push(eq("status", q.status));
  if (q.deviceId) clauses.push(eq("deviceId", q.deviceId));
  if (q.from) clauses.push(since("lastChangedAt", q.from));
  if (q.to) clauses.push(due("lastChangedAt", q.to));
  const signature = (pos: string) => mac(canonical([p?.key.id, sourceId, q, pos]), secret);
  let before = "";
  if (cursor) {
    const [pos, sig] = Buffer.from(cursor, "base64url").toString().split("|");
    check(sig && safeEqual(signature(pos), sig), 422, "invalid_cursor");
    before = pos;
    clauses.push(due("lastChangedAt", before.slice(0, 24)));
  }
  const silences = await tx.list("silences", [since("endsAt", now)]);
  const labels = q.label ? [q.label].flat() : [];
  const matches = (await tx.list("incidents", clauses)).filter(i => {
    if (p && !visible(p, i)) return false;
    i.silenced = muted(i, silences, now);
    return (!before || i.lastChangedAt + i.incidentId < before)
      && (!q.severity || i.severity === q.severity) && (!q.minSeverity || rank(i.severity) >= rank(q.minSeverity))
      && (!q.service || q.service === i.service) && (!q.environment || q.environment === i.environment)
      && (q.acknowledged === undefined || q.acknowledged === i.acknowledged)
      && (q.silenced === undefined || q.silenced === i.silenced)
      && labels.every(pair => Object.entries(i.labels).some(([k, v]) => k + ":" + v === pair));
  }).sort((a, b) => b.lastChangedAt.localeCompare(a.lastChangedAt) || b.incidentId.localeCompare(a.incidentId));
  const items = matches.slice(0, limit).map(detail);
  const hasMore = matches.length > limit;
  const last = items.at(-1);
  const pos = last ? last.lastChangedAt + last.incidentId : "";
  return { items, hasMore, nextCursor: hasMore ? Buffer.from(pos + "|" + signature(pos)).toString("base64url") : null };
}

const actionSchema = z.strictObject({
  expectedRevision: z.int().positive().optional(), durationSeconds: z.int().positive().max(2592000).optional(),
  comment: z.string().max(1024).optional(), resolution: z.string().max(2048).optional()
});
const silenceSchema = z.strictObject({
  incidentId: z.uuid().optional(), sourceId: z.uuid().optional(), service: z.string().min(1).max(128).optional(),
  deviceId: z.string().min(1).max(128).optional(), environment: z.string().min(1).max(64).optional(),
  startsAt: time.optional(), endsAt: time.optional(), durationSeconds: z.int().positive().max(31536000).optional(),
  reason: z.string().max(1024).default("")
});
export async function incidentAction(tx: Transaction, path: string, id: string, body: unknown,
  now: string, options: Options, p: Principal | undefined, query: unknown, secret: string) {
  const actor = p ? "source" : "console";
  if (path === "/events/:id") {
    check(p, 404);
    scope(p, "alerts:read");
    const saved = await tx.get("receipts", receiptId(p.source.id, id));
    check(saved && saved.expiresAt > now, 404, "event_not_found");
    await find(tx, saved.receipt.incidentId, now, p);
    return saved.receipt;
  }
  if (path === "/silences/:id" || path.endsWith("/silences")) {
    if (p) scope(p, "alerts:silence");
    let rule: Silence;
    const deleting = path === "/silences/:id";
    if (deleting) {
      const row = await tx.get("silences", id);
      check(row && (!p || (row.external && row.sourceId === p.source.id && row.incidentId)), 404, "silence_not_found");
      rule = row;
    } else {
      const s = silenceSchema.parse(body);
      const startsAt = s.startsAt ?? now;
      const endsAt = s.endsAt ?? (s.durationSeconds && after(startsAt, s.durationSeconds));
      check(endsAt && endsAt > startsAt && endsAt > now && !(s.durationSeconds && s.endsAt));
      if (p) {
        check(!s.sourceId && !s.service && !s.deviceId && !s.environment && !s.incidentId && endsAt <= after(now, 86400));
        const count = (await tx.list("silences", [since("endsAt", now)])).filter(x => x.sourceId === p.source.id).length;
        check(count < 100, 429, "rate_limited");
      }
      rule = { ...s, id: randomUUID(), startsAt, endsAt, sourceId: p?.source.id ?? s.sourceId, incidentId: p ? id : s.incidentId, external: !!p };
    }
    const i = rule.incidentId ? await find(tx, rule.incidentId, now, p) : null;
    if (i) {
      check(!rule.sourceId || i.sourceId === rule.sourceId);
      rule.sourceId = i.sourceId;
    }
    if (deleting) await tx.remove("silences", rule.id);
    else await tx.put("silences", rule.id, rule, true);
    if (i) {
      i.silenced = muted(i, await tx.list("silences", [since("endsAt", now)]), now);
      await control(tx, i, deleting ? "unsilenced" : "silenced", now, actor, rule.reason);
    }
    return { ...rule, silenceId: rule.id, active: !deleting && rule.startsAt <= now && now < rule.endsAt };
  }
  const op = path.split("/")[3];
  if (p) scope(p, op === "notifications" ? "notifications:read" : op === "ack" || op === "unack" ? "alerts:ack" : "alerts:read");
  const i = await find(tx, id, now, p);
  if (!op) return detail(i);
  if (op === "events") {
    const { cursor, limit } = filters.pick({ cursor: true, limit: true }).parse(query);
    const sign = (position: string) => mac(canonical(["timeline", p?.key.id, id, position]), secret);
    const [position, sig] = cursor?.split(".") ?? [];
    if (cursor) check(position && sig && safeEqual(sign(position), sig), 422, "invalid_cursor");
    const rows = (await tx.list("events", [eq("incidentId", id)]))
      .filter(e => !position || e.revision < Number(position)).sort((a, b) => b.revision - a.revision);
    const items = rows.slice(0, limit);
    const last = String(items.at(-1)?.revision);
    const hasMore = rows.length > limit;
    return { items, hasMore, nextCursor: hasMore ? last + "." + sign(last) : null };
  }
  if (op === "notifications") {
    const rows = await tx.list("deliveries", [eq("incidentId", id)]);
    return { items: rows.map(({ event, status, attempts, updatedAt, revision }) => ({ event, status, attempts, updatedAt, revision })) };
  }
  const data = actionSchema.parse(body ?? {});
  check(i.status === "firing", 409, "incident_closed");
  check(!data.expectedRevision || data.expectedRevision === i.revision, 409, "revision_conflict");
  if (op === "resolve") {
    check(!p, 403);
    const source = await tx.get("sources", i.sourceId);
    check(source, 404);
    await close(tx, i, source, now, options.notifications, "manual", data.resolution ?? data.comment);
  } else {
    if (op === "ack") {
      i.acknowledged = true;
      i.acknowledgedAt = now;
      i.acknowledgedUntil = data.durationSeconds ? after(now, data.durationSeconds) : null;
      i.ackComment = data.comment ?? null;
    } else clearAck(i);
    await control(tx, i, op === "ack" ? "acknowledged" : "unacknowledged", now, actor, data.comment);
  }
  return detail(i);
}

import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AlertIncident, AlertReceipt, AlertTimelineEvent, NotificationEvent } from "@dsc/shared";
import { safeEqual } from "../auth.js";
import type { ProviderKind } from "./providers.js";

export class AlertError extends Error {
  constructor(public statusCode: number, public code: string) { super(code); }
}
export function check(value: unknown, status = 422, code = "invalid_payload"): asserts value {
  if (!value) throw new AlertError(status, code);
}
export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const mac = (s: string, key: string) => createHmac("sha256", key).update(s).digest("hex");
export const after = (now: string, seconds: number) => new Date(Date.parse(now) + seconds * 1000).toISOString();
export const severities = ["info", "warning", "error", "critical", "emergency"] as const;
export const severity = z.enum(severities);
export const rank = (s: AlertIncident["severity"]) => severities.indexOf(s);
export const notice = z.enum(["firing", "severity_increased", "repeat", "resolved", "expired"]);
const defaults: NotificationEvent[] = ["firing", "severity_increased", "resolved"];
export const defaultEvents = () => [...defaults];
const scopes = z.enum(["alerts:write", "alerts:read", "alerts:ack", "alerts:silence", "notifications:request",
  "notifications:read", "notifications:route", "notifications:bypass-cooldown", "severity:emergency"]);
export const time = z.iso.datetime({ offset: true }).transform(s => new Date(s).toISOString());
const name = z.string().trim().min(1).max(128).normalize();
const tag = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const tokenId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const field = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/)
  .refine(k => !["__proto__", "prototype", "constructor"].includes(k));
const labels = (size: number) => z.record(field, z.string().max(size).normalize()).refine(v => Object.keys(v).length <= 32);
const unique = (x: string[]) => new Set(x).size === x.length;
const deviceId = z.string().min(1).max(128);
const environment = name.pipe(z.string().max(64));
export const eventSchema = z.strictObject({
  eventId: tokenId, action: z.enum(["fire", "update", "heartbeat", "resolve"]),
  incidentId: z.uuid().optional(), fingerprint: z.string().min(1).max(256).normalize().optional(),
  service: name.optional(), environment: environment.optional(), deviceId: deviceId.optional(), key: tokenId.optional(),
  severity: severity.optional(), title: z.string().trim().min(1).max(256).optional(),
  description: z.string().max(4096).optional(), labels: labels(256).optional(), annotations: labels(1024).optional(),
  links: z.array(z.strictObject({
    type: z.enum(["runbook", "dashboard", "logs", "other"]), title: name,
    url: z.url({ protocol: /^https$/ }).max(2048).refine(s => {
      if (!URL.canParse(s)) return false;
      const u = new URL(s);
      return !u.username && !u.password;
    })
  })).max(8).optional(),
  occurredAt: time.optional(), sequence: z.int().nonnegative().optional(), expectedRevision: z.int().positive().optional(),
  expiresAt: time.optional(), heartbeatTtlSeconds: z.int().min(30).max(604800).optional(),
  notify: z.boolean().optional(), notifyOn: z.array(notice).min(1).max(5).refine(unique).optional(),
  routeTags: z.array(tag).min(1).max(8).refine(unique).optional(), bypassCooldown: z.boolean().optional(),
  resolution: z.string().max(2048).optional()
}).refine(e => {
  if ((e.expiresAt && e.heartbeatTtlSeconds) || (e.notify === false && e.bypassCooldown)) return false;
  if (e.action !== "resolve" && e.resolution !== undefined) return false;
  if (e.action === "fire") return !!(!e.incidentId && e.service && e.title && e.severity && (e.fingerprint || e.key));
  if (!e.incidentId && !e.fingerprint && !(e.service && e.key)) return false;
  const content = [e.title, e.description, e.links, e.annotations, e.severity];
  const intent = [e.notify, e.notifyOn, e.routeTags, e.bypassCooldown];
  const lease = [e.expiresAt, e.heartbeatTtlSeconds];
  if (e.action === "update") return [...content, ...intent, ...lease].some(x => x !== undefined);
  return [...content, ...(e.action === "heartbeat" ? intent : lease)].every(x => x === undefined);
});
export type Input = z.infer<typeof eventSchema>;

const names = z.array(name).max(128);
const tags = z.array(tag).max(64);
const quota = z.strictObject({
  eventsPerMinute: z.int().positive().max(60000).default(600),
  maxActiveIncidents: z.int().positive().max(100000).default(5000)
});
export const sourceSchema = z.strictObject({
  slug: tag, displayName: name, description: z.string().max(1024).default(""),
  enabled: z.boolean().default(true), defaultNotify: z.boolean().default(false), maxSeverity: severity.default("critical"),
  allowedServices: names.default([]), allowedEnvironments: names.default([]),
  allowedDevices: z.array(deviceId).max(256).default([]), allowedRouteTags: tags.default([]),
  limits: quota.prefault({})
});
export type Source = z.infer<typeof sourceSchema> & { id: string; createdAt: string; };
export const internalId = "00000000-0000-4000-8000-000000000001";
export const keySchema = z.strictObject({
  name, scopes: z.array(scopes).min(1).max(9).refine(unique), expiresAt: time.optional(),
  restrictions: z.strictObject({
    services: names.optional(), environments: names.optional(), devices: z.array(deviceId).max(256).optional(),
    routeTags: tags.optional(), maxSeverity: severity.optional()
  }).default({})
});
export type Key = z.infer<typeof keySchema> & {
  id: string; sourceId: string; digest: string; createdAt: string; revokedAt?: string; lastUsedAt?: string;
};
export type Principal = { source: Source; key: Key; };
export function issue(sourceId: string, data: z.infer<typeof keySchema>, pepper: string, now: string) {
  check(pepper && sourceId !== internalId && (!data.expiresAt || data.expiresAt > now));
  const id = randomUUID();
  const token = "gla_" + id + "." + randomBytes(32).toString("base64url");
  return { token, key: { ...data, id, sourceId, digest: mac(token, pepper), createdAt: now } };
}
export function authenticate(token: string, pepper: string, key: Key | undefined, source: Source | undefined, now: string): Principal {
  const valid = safeEqual(mac(token, pepper), key?.digest ?? "0".repeat(64));
  check(pepper && valid && key && !key.revokedAt && (!key.expiresAt || key.expiresAt > now)
    && source?.enabled && key.sourceId === source.id && source.id !== internalId, 401, "invalid_ingest_key");
  return { key, source };
}
export function scope(p: Principal, s: z.infer<typeof scopes>) {
  check(p.key.scopes.includes(s), 403, "insufficient_scope");
}
export function visible({ source, key }: Principal, i: AlertIncident) {
  const r = key.restrictions;
  return i.sourceId === source.id && (!source.allowedServices.length || source.allowedServices.includes(i.service))
    && (!r.services || r.services.includes(i.service))
    && (!source.allowedEnvironments.length || source.allowedEnvironments.includes(i.environment))
    && (!r.environments || r.environments.includes(i.environment))
    && (!i.deviceId || ((!source.allowedDevices.length || source.allowedDevices.includes(i.deviceId))
      && (!r.devices || r.devices.includes(i.deviceId))));
}

const quiet = z.strictObject({
  enabled: z.boolean().default(true),
  timezone: z.string().max(80).refine(s => {
    try { new Intl.DateTimeFormat("en", { timeZone: s }); return true; } catch { return false; }
  }),
  days: z.array(z.int().min(1).max(7)).min(1).max(7).default([1, 2, 3, 4, 5, 6, 7]),
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  mode: z.enum(["suppress", "defer"]).default("defer"), bypassMinSeverity: severity.optional()
}).refine(q => q.start !== q.end);
export const routeSchema = z.strictObject({
  name, enabled: z.boolean().default(true), priority: z.int().default(0), routeTag: tag.optional(),
  match: z.strictObject({
    sources: names.optional(), services: names.optional(), environments: names.optional(),
    minSeverity: severity.optional(), labels: labels(256).optional()
  }).default({}),
  notifyOn: z.array(notice).max(5).default(defaultEvents), channels: z.array(z.uuid()).min(1).max(32),
  cooldownSeconds: z.int().min(0).max(604800).default(900),
  repeatIntervalSeconds: z.int().min(60).max(604800).optional(), maxRepeats: z.int().min(0).max(100).default(3),
  allowCooldownBypass: z.boolean().default(false), continueMatching: z.boolean().default(false),
  quietHours: quiet.optional()
});
export type Route = z.infer<typeof routeSchema> & { id: string; };
export const ruleSchema = z.strictObject({
  name, enabled: z.boolean().default(true), metric: z.enum(["cpuUsagePercent", "memoryUsagePercent", "diskUsagePercent", "cpuTemperatureC", "offline"]),
  deviceId: deviceId.optional(), threshold: z.number().min(0).max(250), recoveryThreshold: z.number().min(0).max(250).optional(),
  severity: severity.default("warning"), notify: z.boolean().default(false), routeTags: tags.default([])
}).refine(r => r.recoveryThreshold === undefined || r.recoveryThreshold <= r.threshold);
export type Rule = z.infer<typeof ruleSchema> & { id: string; };
export interface Settings { ingestEnabled: boolean; notificationsEnabled: boolean; rules: Rule[]; }
export interface Channel { id: string; name: string; enabled: boolean; kind: ProviderKind; sealed: string; version: number; }
export interface Identity {
  id: string; sourceId: string; generation: number; lastIncidentId: string; sequence?: number;
  service: string; environment: string; deviceId: string | null; key: string | null; createdAt: string;
}
export interface Incident extends AlertIncident { identityId: string; generation: number; ttl?: number; requestingKey?: string; }
export interface Silence {
  id: string; incidentId?: string; sourceId?: string; service?: string; environment?: string; deviceId?: string;
  startsAt: string; endsAt: string; reason: string; external: boolean;
}
export interface Delivery {
  id: string; incidentId: string; sourceId: string; channelId: string; channelVersion: number; routeId: string;
  event: NotificationEvent; revision: number; attempts: number; status: "queued" | "deferred" | "sending" | "delivered" | "dead" | "cancelled";
  createdAt: string; nextAttemptAt: string; lease?: string; updatedAt: string; bypass: boolean;
}
export interface Tables {
  sources: Source;
  keys: Key;
  identities: Identity;
  incidents: Incident;
  events: AlertTimelineEvent & { severity: AlertIncident["severity"]; comment?: string; };
  receipts: { hash: string; expiresAt: string; receipt: AlertReceipt; };
  silences: Silence;
  channels: Channel;
  routes: Route;
  deliveries: Delivery;
  attempts: { id: string; deliveryId: string; code: string; at: string; channelId: string; sourceId: string; };
  state: Settings | { deliveredAt: string; repeats: number; };
  audit: { id: string; action: string; target: string; at: string; };
}
export interface Options {
  ingest: boolean; notifications: boolean; https: boolean; pepper: string; encryptionKey: string;
  maxEventBytes: number; maxBatchBytes: number; maxBatchItems: number; receiptSeconds: number;
  pollMs: number; scanSeconds: number; concurrency: number; attempts: number; timeoutMs: number;
}

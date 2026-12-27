import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest, HTTPMethods } from "fastify";
import { z } from "zod";
import { AuthFailureRateLimiter, getBearerToken, safeEqual } from "../auth.js";
import { audit, manage, testIncident } from "./admin.js";
import { ingest } from "./engine.js";
import { Quotas } from "./limits.js";
import { AlertError, authenticate, check, eventSchema, mac, scope, type Options, type Principal } from "./model.js";
import { incidentAction, incidents } from "./queries.js";
import { sendNotification } from "./providers.js";
import type { AlertStore, Transaction } from "./store.js";

interface Context {
  store: AlertStore;
  options: Options;
  quotas: Quotas;
  session: (req: FastifyRequest) => string | null;
  secret: string;
  reauth: (s: string) => boolean;
  origins: Set<string>;
  deviceExists: (id: string) => Promise<boolean>;
}

function parseJson(raw: string) {
  // Scan string tokens before JSON.parse can silently discard duplicate keys.
  const stack: Set<string>[] = [];
  for (const match of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]/g)) {
    const token = match[0];
    if (token === "[" || token === "{") {
      check(stack.length < 12, 400, "invalid_json");
      stack.push(new Set());
    } else if (token === "]" || token === "}") stack.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1));
      const current = stack.at(-1);
      check(current && !current.has(key) && !["__proto__", "constructor", "prototype"].includes(key), 400, "invalid_json");
      current.add(key);
    }
  }
  return JSON.parse(raw, (key, value) => {
    // Lone surrogate code units cannot round-trip through MySQL utf8mb4.
    check(!/[\uD800-\uDFFF]/u.test(key) && (typeof value !== "string" || !/[\uD800-\uDFFF]/u.test(value)), 400, "invalid_json");
    return value;
  });
}
function failure(error: unknown) {
  if (error instanceof AlertError) return error;
  if (error instanceof z.ZodError) return new AlertError(422, "invalid_payload");
  const status = (error as { statusCode?: number; })?.statusCode;
  if (status === 400 || error instanceof SyntaxError) return new AlertError(400, "invalid_json");
  if (status === 413) return new AlertError(413, "payload_too_large");
  if (status === 415) return new AlertError(415, "unsupported_media_type");
  return new AlertError(503, "alerts_unavailable");
}
const shared = [
  "GET /capabilities", "GET /incidents", "GET /incidents/:id", "GET /incidents/:id/events",
  "GET /incidents/:id/notifications", "POST /incidents/:id/ack", "POST /incidents/:id/unack", "DELETE /silences/:id"
];
const external = ["POST /events", "POST /events/batch", "GET /events/:id", "POST /incidents/:id/silences"];
const admin = [
  "GET /summary", "POST /incidents/:id/resolve", "GET /sources", "POST /sources", "GET /sources/:id", "PUT /sources/:id",
  "POST /sources/:id/disable", "GET /sources/:id/keys", "POST /sources/:id/keys", "POST /keys/:id/rotate", "POST /keys/:id/revoke",
  "GET /silences", "POST /silences", "GET /channels", "POST /channels", "GET /channels/:id", "PUT /channels/:id",
  "POST /channels/:id/test", "GET /routes", "POST /routes", "GET /routes/:id", "PUT /routes/:id", "POST /routes/preview",
  "GET /deliveries", "GET /deliveries/:id", "POST /deliveries/:id/retry", "GET /settings", "PUT /settings",
  "GET /health", "GET /metrics", "GET /audit", "GET /rules", "POST /rules", "PUT /rules/:id"
];

export async function registerAlerts(app: FastifyInstance, ctx: Context) {
  const { options, store, quotas } = ctx;
  const { metrics } = store;
  const failures = new AuthFailureRateLimiter();
  const authorize = async (tx: Transaction, token: string, now: string) => {
    check(options.ingest && tx.settings.ingestEnabled, 503, "alerts_unavailable");
    const match = /^gla_([a-f0-9-]{36})\.[A-Za-z0-9_-]{43}$/.exec(token);
    const key = match ? await tx.get("keys", match[1]) : undefined;
    const source = key && await tx.get("sources", key.sourceId);
    return authenticate(token, options.pepper, key, source, now);
  };
  await app.register(async api => {
    api.removeContentTypeParser("application/json");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    api.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, raw, done) => {
      try { done(null, parseJson(typeof raw === "string" ? raw : decoder.decode(raw))); } catch { done(new AlertError(400, "invalid_json")); }
    });
    api.setErrorHandler((error, req, reply) => {
      const { statusCode, code } = failure(error);
      if (req.routeOptions.url?.startsWith("/api/alerts/v1/events") && req.method === "POST") metrics.rejected++;
      if (statusCode === 429) {
        metrics.limited++;
        reply.header("Retry-After", "60");
      }
      if (statusCode >= 500) req.log.warn({ code }, "alert request failed");
      return reply.code(statusCode).send({ ok: false, requestId: req.id, error: code, retryable: statusCode >= 500 || statusCode === 429 });
    });
    for (const consoleApi of [false, true]) for (const spec of [...shared, ...(consoleApi ? admin : external)]) {
      const [method, path] = spec.split(" ");
      const write = method !== "GET";
      const sensitive = consoleApi && write && !path.startsWith("/incidents/") && !path.startsWith("/silences") && path !== "/routes/preview";
      const batch = path === "/events/batch";
      const events = batch || path === "/events";
      const url = (consoleApi ? "/api/admin/alerts/v1" : "/api/alerts/v1") + path;
      api.route({
        method: method as HTTPMethods, url, bodyLimit: batch ? options.maxBatchBytes : options.maxEventBytes,
        onRequest: async (req, reply) => {
          reply.header("Cache-Control", "private, no-store");
          check(!options.https || req.protocol === "https", 400, "https_required");
          check(!req.headers["content-encoding"], 415, "unsupported_media_type");
          if (write && req.headers["content-type"])
            check(/^application\/json(?:;|$)/i.test(req.headers["content-type"]), 415, "unsupported_media_type");
          if (!consoleApi) return;
          const session = ctx.session(req);
          check(session, 401, "unauthorized");
          const origin = req.headers.origin;
          check(!origin || origin === req.protocol + "://" + req.host || ctx.origins.has(origin), 403, "invalid_origin");
          if (write) check(safeEqual(String(req.headers["x-csrf-token"] ?? ""), mac(session, ctx.secret)), 403, "invalid_csrf");
          if (sensitive) {
            const key = "admin:" + req.ip;
            check(failures.allow(key), 429, "rate_limited");
            if (!ctx.reauth(String(req.headers["x-alert-reauth"] ?? ""))) {
              failures.recordFailure(key);
              throw new AlertError(403, "reauth_required");
            }
            failures.clear(key);
          }
        },
        handler: async (req, reply) => {
          const { id = "" } = req.params as { id?: string; };
          const now = new Date().toISOString();
          const token = getBearerToken(req.headers.authorization) ?? "";
          const header = req.headers["idempotency-key"];
          let principal: Principal | undefined;
          if (!consoleApi) {
            check(failures.allow(req.ip), 429, "rate_limited");
            try { principal = await store.run(tx => authorize(tx, token, now)); }
            catch (e) {
              if (e instanceof AlertError && e.statusCode === 401) failures.recordFailure(req.ip);
              throw e;
            }
            failures.clear(req.ip);
            if (events) scope(principal, "alerts:write");
          }
          const inputs = batch ? z.strictObject({ events: z.array(z.unknown()).min(1).max(options.maxBatchItems) }).parse(req.body).events : [req.body];
          if (principal) await quotas.debit(principal, inputs.length, write);
          const execute = <T>(handler: (tx: Transaction, p?: Principal) => Promise<T>) => store.run(async tx => {
            const p = consoleApi ? undefined : await authorize(tx, token, new Date().toISOString());
            if (p && (!p.key.lastUsedAt || Date.parse(now) - Date.parse(p.key.lastUsedAt) >= 60000))
              await tx.put("keys", p.key.id, { ...p.key, lastUsedAt: now });
            return handler(tx, p);
          });
          if (events) {
            check(!batch || !header, 400, "unexpected_idempotency_key");
            const seen = new Set<string>();
            const results = [];
            let accepted = 0, replayed = 0;
            for (const [index, input] of inputs.entries()) {
              const start = performance.now();
              let eventId: string | null = null;
              try {
                check(input && typeof input === "object" && !Array.isArray(input));
                check(Buffer.byteLength(JSON.stringify(input)) <= options.maxEventBytes, 413, "payload_too_large");
                const supplied = (input as { eventId?: unknown; }).eventId;
                check(supplied || header, 400, "missing_idempotency_key");
                check(!header || supplied === undefined || supplied === header, 409, "idempotency_conflict");
                const e = eventSchema.parse({ ...input, eventId: supplied ?? header });
                eventId = e.eventId;
                check(!seen.has(eventId), 409, "idempotency_conflict");
                seen.add(eventId);
                if (e.deviceId && e.action === "fire") check(await ctx.deviceExists(e.deviceId), 422, "invalid_device_reference");
                const receipt = await execute(async (tx, p) => ingest(tx, options, p!.source, e, req.id, new Date().toISOString(), p!.key));
                const statusCode = receipt.result === "created" ? 201 : 200;
                if (receipt.idempotentReplay) { replayed++; metrics.replayed++; }
                else {
                  accepted++;
                  metrics.accepted++;
                  if (receipt.deduplicated) metrics.deduplicated++;
                }
                if (!batch) return reply.code(statusCode).send(receipt);
                results.push({
                  index, eventId, statusCode, ok: true, incidentId: receipt.incidentId,
                  result: receipt.result, notificationDecision: receipt.notification.decision
                });
              } catch (e) {
                if (!batch) throw e;
                metrics.rejected++;
                const { statusCode, code } = failure(e);
                if (statusCode === 429) metrics.limited++;
                results.push({ index, eventId, statusCode, ok: false, error: code, retryable: statusCode === 429 || statusCode >= 500 });
              } finally { metrics.ingest.observe(start); }
            }
            return { ok: true, requestId: req.id, summary: { total: inputs.length, accepted, replayed, failed: inputs.length - accepted - replayed }, results };
          }
          if (path === "/channels/:id/test") {
            const channel = await store.run(async tx => {
              const row = await tx.get("channels", id);
              check(row?.enabled && options.notifications && tx.settings.notificationsEnabled, 409, "channel_disabled");
              await audit(tx, spec, id, now);
              return row;
            });
            return sendNotification(channel, { deliveryId: randomUUID(), event: "test", timestamp: now, incident: testIncident(now) },
              options.encryptionKey, options.timeoutMs);
          }
          return execute(async (tx, p) => {
            if (path === "/capabilities") {
              const notifications = options.notifications && tx.settings.notificationsEnabled;
              return {
                apiVersion: "v1", enabled: true, ingest: options.ingest && tx.settings.ingestEnabled, notifications,
                features: { batch: true, heartbeat: true, ack: true, silence: true, notifications },
                csrfToken: consoleApi ? mac(ctx.session(req)!, ctx.secret) : undefined,
                scopes: p?.key.scopes, allowedRouteTags: p?.source.allowedRouteTags.filter(t => !p.key.restrictions.routeTags || p.key.restrictions.routeTags.includes(t)),
                limits: {
                  maxEventBytes: options.maxEventBytes, maxBatchBytes: options.maxBatchBytes, maxBatchItems: options.maxBatchItems,
                  maxHeartbeatTtlSeconds: 604800, maxSeverity: p?.key.restrictions.maxSeverity ?? p?.source.maxSeverity
                }
              };
            }
            if (path === "/incidents") {
              if (p) scope(p, "alerts:read");
              return incidents(tx, req.query, now, ctx.secret, p);
            }
            if (path.startsWith("/incidents/") || path === "/events/:id" || (write && path.startsWith("/silences"))) {
              if (consoleApi && write) await audit(tx, spec, id, now);
              return incidentAction(tx, path, id, req.body, now, options, p, req.query, ctx.secret);
            }
            check(consoleApi, 403);
            if (path === "/health" || path === "/metrics") {
              return metrics.read(tx, options, quotas.degraded, path === "/metrics", Date.now());
            }
            return manage(tx, method, path, id, req.body, now, options);
          });
        }
      });
    }
  });
}

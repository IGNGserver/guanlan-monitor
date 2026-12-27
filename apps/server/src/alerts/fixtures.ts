import { randomBytes, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import Fastify from "fastify";
import type { TestContext } from "node:test";
import { Quotas } from "./limits.js";
import { registerAlerts } from "./routes.js";
import type { AlertStore } from "./store.js";
import type { Options } from "./model.js";

export const options: Options = {
  https: false, ingest: true, notifications: true, pepper: randomBytes(32).toString("hex"), encryptionKey: randomBytes(32).toString("base64"),
  maxBatchBytes: 524288, maxEventBytes: 32768, maxBatchItems: 100, receiptSeconds: 604800,
  pollMs: 2000, scanSeconds: 15, concurrency: 4, attempts: 6, timeoutMs: 1000
};
export const fire = {
  action: "fire", service: "queue", environment: "prod", title: "Lag", severity: "error",
  key: "lag", labels: { region: "east" }, eventId: "start"
};
export async function setup(t: TestContext, store: AlertStore) {
  const app = Fastify();
  t.after(async () => app.close());
  const secret = randomUUID();
  await registerAlerts(app, {
    store, options, quotas: new Quotas(null, "test"), origins: new Set(), secret,
    session: req => req.headers.cookie === secret ? "test" : null, reauth: s => s === secret,
    deviceExists: async id => id === "known"
  });
  const base = "/api/admin/alerts/v1";
  const csrf = (await app.inject({ url: base + "/capabilities", headers: { cookie: secret } })).json().csrfToken;
  assert.ok(csrf);
  const admin = async (path: string, payload?: object, method: "GET" | "POST" | "PUT" | "DELETE" = payload ? "POST" : "GET") => {
    const res = await app.inject({ url: base + path, method, payload, headers: { cookie: secret, "x-csrf-token": csrf, "x-alert-reauth": secret } });
    assert.equal(res.statusCode, 200, path + " " + res.statusCode);
    return res.json();
  };
  const source = async (slug: string, scopes = ["alerts:write", "alerts:read", "alerts:ack", "alerts:silence", "notifications:request", "notifications:read", "notifications:route"]) => {
    const s = await admin("/sources", { slug, displayName: slug, allowedRouteTags: ["ops"] });
    return admin("/sources/" + s.id + "/keys", { name: "test", scopes });
  };
  const { key, token } = await source("job");
  const api = (path: string, payload?: object | string, credential = token, method: "POST" | "GET" | "DELETE" = payload ? "POST" : "GET", headers = {}) =>
    app.inject({ url: "/api/alerts/v1" + path, payload, method, headers: { authorization: "Bearer " + credential, ...(payload ? { "content-type": "application/json" } : {}), ...headers } });
  const route = async (config = {}) => {
    const channel = await admin("/channels", { name: "test", kind: "webhook", config: { url: "https://notify.example.org/test" } });
    return admin("/routes", { name: "main", routeTag: "ops", channels: [channel.id], ...config });
  };
  return { admin, api, source, key, token, app, secret, base, route, store };
}

export async function contract(t: TestContext, store: AlertStore) {
  const { api, route, admin } = await setup(t, store);
  await route();
  const receipts = await Promise.all(Array.from({ length: 4 }, () => api("/events", { ...fire, notify: true })));
  assert.deepEqual(receipts.map(r => r.statusCode), [201, 201, 201, 201]);
  assert.equal(receipts.filter(r => !r.json().idempotentReplay).length, 1);
  const i = receipts[0].json();
  assert.equal(i.notification.queuedCount, 1);
  const health = await admin("/health");
  assert.equal(health.active, 1);
  assert.equal(health.pending, 1);
  assert.ok(health.oldestPendingAt);
  assert.equal((await api("/events", { ...fire, title: "conflict" })).statusCode, 409);
  const merged = (await api("/events", { ...fire, eventId: "again" })).json();
  assert.equal(merged.occurrenceCount, 2);
  assert.equal(merged.incidentId, i.incidentId);
  assert.equal((await api("/events/start")).json().receiptId, i.receiptId);
  assert.equal((await api("/events", { action: "update", eventId: "stop", incidentId: i.incidentId, notify: false })).json().notification.reason, "caller_disabled");
  const jobs = (await admin("/deliveries")).items;
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, "cancelled");
  const metrics = await admin("/metrics");
  assert.equal(metrics.guanlan_alert_ingest_total, 3);
  assert.equal(metrics.guanlan_alert_deduplicated_total, 1);
  assert.equal(metrics.guanlan_alert_ingest_rejected_total, 1);
  assert.equal(metrics.guanlan_alert_idempotent_replay_total, 3);
  assert.equal(metrics.guanlan_alert_ingest_duration_ms.count, 7);
  assert.equal(metrics.guanlan_notification_outbox_pending, 0);
  assert.ok(!JSON.stringify(metrics).includes(i.incidentId));
  assert.equal((await api("/incidents/" + i.incidentId + "/events")).json().items.length, 3);
}

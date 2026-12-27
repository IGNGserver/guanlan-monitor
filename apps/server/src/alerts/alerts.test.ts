import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { contract, fire, options, setup } from "./fixtures.js";
import { fingerprint } from "./engine.js";
import { after, eventSchema, internalId, ruleSchema, routeSchema } from "./model.js";
import { quietAt } from "./policy.js";
import { AlertStore, alertSchema } from "./store.js";
import { deliver, evaluate, scan } from "./worker.js";

async function local(t: TestContext) {
  const dir = await mkdtemp(".alerts-test-");
  t.after(() => rm(dir, { recursive: true }));
  const file = dir + "/alerts.json";
  const changes: string[] = [];
  const store = new AlertStore(null, file, e => changes.push(e.change));
  await store.init();
  return { file, store, changes };
}
test("local transactions match SQL and commit before invalidation", async t => {
  const { store, changes, file } = await local(t);
  await contract(t, store);
  const reopened = new AlertStore(null, file);
  await reopened.init();
  assert.equal((await reopened.run(tx => tx.list("incidents"))).length, 1);
  assert.deepEqual(changes, ["fired", "repeated", "updated"]);
  assert.equal(alertSchema().length, 13);
  const snapshot = await readFile(file, "utf8");
  assert.ok(!snapshot.includes("gla_") && !snapshot.includes("notify.example"));
  await writeFile(file, "{");
  await assert.rejects(reopened.init());
});
test("canonical fingerprint vector, schema constraints", () => {
  const e = eventSchema.parse(fire);
  const source = "11111111-1111-4111-8111-111111111111";
  assert.equal(fingerprint(source, e), "ea813d4f58a0fa3b847a6c8c997656a02740597ec6f1ba7f9845edf92b86f11a");
  assert.notEqual(fingerprint(source, { ...e, deviceId: "A" }), fingerprint(source, { ...e, deviceId: "a" }));
  for (const input of [{ ...fire, routeTags: ["a", "a"] }, { ...fire, notify: false, bypassCooldown: true },
  { ...fire, links: [{ title: "x", type: "other", url: "http://invalid.test" }] },
  { ...fire, heartbeatTtlSeconds: 29 }, { ...fire, expiresAt: "2026-01-01" }, { ...fire, action: "heartbeat" }])
    assert.equal(eventSchema.safeParse(input).success, false);
});
test("independent credentials, source isolation, CSRF, rotation and revoked keys", async t => {
  const { api, admin, app, source, key, secret, base } = await setup(t, (await local(t)).store);
  assert.equal((await app.inject({ url: base + "/metrics" })).statusCode, 401);
  const other = await source("other");
  const limited = await source("limited", ["alerts:write"]);
  const id = (await api("/events", fire)).json().incidentId;
  assert.equal((await api("/events", fire, secret)).statusCode, 401);
  assert.equal((await api("/incidents/" + id, undefined, other.token)).statusCode, 404);
  assert.equal((await api("/incidents/" + id + "/ack", {}, other.token)).statusCode, 404);
  assert.equal((await api("/events", { action: "resolve", incidentId: id, eventId: "resolve" }, other.token)).statusCode, 404);
  assert.equal((await api("/events", { ...fire, notify: true }, limited.token)).statusCode, 403);
  assert.equal((await api("/events", { ...fire, routeTags: ["forbidden"] })).statusCode, 403);
  assert.equal((await api("/events", { ...fire, severity: "emergency" })).statusCode, 403);
  assert.equal((await api("/events", { ...fire, deviceId: "unknown" })).statusCode, 422);
  assert.equal((await app.inject({ url: base + "/sources", method: "POST", headers: { cookie: secret }, payload: {} })).statusCode, 403);
  assert.equal((await app.inject({ url: base + "/sources", headers: { cookie: secret, origin: "https://untrusted.example" } })).statusCode, 403);
  const rotated = await admin("/keys/" + key.id + "/rotate", {});
  assert.equal((await api("/capabilities")).statusCode, 401);
  assert.equal((await api("/capabilities", undefined, rotated.token)).statusCode, 200);
  await admin("/keys/" + rotated.key.id + "/revoke", {});
  assert.equal((await api("/capabilities", undefined, rotated.token)).statusCode, 401);
  assert.ok(!(await admin("/sources/" + key.sourceId + "/keys")).items.some((k: object) => "digest" in k || "token" in k));
});
test("partial batch, paging, payload limits and duplicate JSON keys", async t => {
  const { api } = await setup(t, (await local(t)).store);
  const batch = await api("/events/batch", { events: [fire, fire, {}, { ...fire, eventId: "two", key: "other" }] });
  assert.deepEqual(batch.json().summary, { total: 4, accepted: 2, replayed: 0, failed: 2 });
  const page = (await api("/incidents?limit=1&label=region:east")).json();
  assert.ok(page.nextCursor);
  const next = (await api("/incidents?limit=1&label=region:east&cursor=" + page.nextCursor)).json();
  assert.notEqual(page.items[0].incidentId, next.items[0].incidentId);
  assert.equal((await api("/incidents?limit=1&cursor=" + page.nextCursor)).statusCode, 422);
  assert.equal((await api("/events", '{"action":"fire","action":"update"}')).statusCode, 400);
  assert.equal((await api("/events", { ...fire, title: "\uD800" })).statusCode, 400);
  assert.equal((await api("/events", { ...fire, eventId: "emoji", key: "emoji", title: "报警🔔" })).statusCode, 201);
  assert.equal((await api("/events", fire, undefined, "POST", { "content-encoding": "gzip" })).statusCode, 415);
  assert.equal((await api("/events", { ...fire, title: "a".repeat(33000) })).statusCode, 413);
});
test("leases, sequence watermarks, controls, stale generation and expiry", async t => {
  const { store } = await local(t);
  const { api } = await setup(t, store);
  const id = (await api("/events", { ...fire, sequence: 1, heartbeatTtlSeconds: 30 })).json().incidentId;
  const path = "/incidents/" + id;
  const heartbeat = { action: "heartbeat", incidentId: id, eventId: "ping", sequence: 2 };
  assert.equal((await api("/events", heartbeat)).json().occurrenceCount, 1);
  assert.equal((await api("/events", { ...heartbeat, eventId: "old" })).statusCode, 409);
  assert.equal((await api(path + "/ack", { expectedRevision: 1 })).statusCode, 409);
  assert.equal((await api(path + "/ack", { durationSeconds: 10 })).json().acknowledged, true);
  const silence = (await api(path + "/silences", { durationSeconds: 60 })).json();
  assert.equal((await api(path)).json().silenced, true);
  await api("/silences/" + silence.id, undefined, undefined, "DELETE");
  assert.equal((await api(path)).json().silenced, false);
  await store.run(tx => scan(tx, options, after(new Date().toISOString(), 15)));
  assert.equal((await api(path)).json().acknowledged, false);
  await store.run(tx => scan(tx, options, after(new Date().toISOString(), 60)));
  assert.equal((await api(path)).json().status, "expired");
  const second = (await api("/events", { ...fire, eventId: "new", sequence: 3 })).json();
  assert.notEqual(second.incidentId, id);
  assert.equal((await api("/events", { ...heartbeat, action: "resolve", sequence: 4, eventId: "stale" })).statusCode, 409);
  assert.equal((await api("/incidents/" + second.incidentId)).json().status, "firing");
});
test("outbox retries with stable ID, dead letters, recovery delivery and manual replay", async t => {
  const { store } = await local(t);
  const { api, admin, route } = await setup(t, store);
  await route();
  const first = (await api("/events", { ...fire, notify: true })).json();
  const job = (await admin("/deliveries")).items[0];
  const lookup = () => admin("/deliveries/" + job.id);
  await deliver(store, options, job.id, async () => ({ ok: false, code: "timeout", retryable: true }));
  const retry = await lookup();
  assert.equal(retry.status, "queued");
  await deliver(store, options, job.id, async () => ({ ok: false, code: "http_400", retryable: false }), () => retry.nextAttemptAt);
  assert.equal((await lookup()).status, "dead");
  assert.equal((await admin("/health")).status, "degraded");
  await admin("/deliveries/" + job.id + "/retry", {});
  await deliver(store, options, job.id, async (_, msg) => {
    assert.equal(msg.deliveryId, job.id);
    return { ok: true, code: "http_200", retryable: false };
  });
  assert.equal((await lookup()).history.length, 3);
  const metrics = await admin("/metrics");
  assert.equal(metrics.guanlan_notification_delivery_duration_ms.count, 3);
  assert.equal(metrics.guanlan_notification_retry_total, 1);
  assert.equal(metrics.guanlan_notification_dead_total, 1);
  assert.equal((await admin("/health")).dead, 0);
  store.metrics.lastPollAt = after(new Date().toISOString(), -600);
  assert.equal((await admin("/health")).stalled, true);
  const resolved = await api("/events", { eventId: "end", action: "resolve", incidentId: first.incidentId });
  assert.equal(resolved.json().notification.queuedCount, 1);
  assert.equal((await api("/events", { eventId: "end2", action: "resolve", incidentId: first.incidentId, notify: false })).json().result, "already_resolved");
  assert.equal((await admin("/health")).pending, 0);
});
test("quiet hours use the preceding weekday after midnight and respect DST", () => {
  const q = routeSchema.parse({
    name: "night", channels: [randomUUID()], quietHours: {
      timezone: "America/New_York", days: [6], start: "23:00", end: "03:00"
    }
  }).quietHours!;
  assert.equal(quietAt(q, "2026-11-01T05:30:00Z"), true);
  assert.equal(quietAt(q, "2026-11-01T06:30:00Z"), true);
  assert.equal(quietAt(q, "2026-11-01T08:00:00Z"), false);
});
test("threshold crossing, hysteresis, unavailable readings and common notification pipeline", async t => {
  const { store } = await local(t);
  const { route } = await setup(t, store);
  await route();
  const rule = { ...ruleSchema.parse({ metric: "cpuUsagePercent", name: "Busy", threshold: 90, recoveryThreshold: 70, notify: true }), id: randomUUID() };
  const sample = (cpuUsagePercent: number | null) => store.run(tx => evaluate(tx, options,
    { deviceId: "host", status: "online", cpuUsagePercent, memoryUsagePercent: null, diskUsagePercent: null }, [rule], new Date().toISOString()));
  for (const value of [80, 95, 95, null, 85]) await sample(value);
  const [i] = await store.run(tx => tx.list("incidents"));
  assert.equal(i.sourceId, internalId);
  assert.equal(i.occurrenceCount, 1);
  assert.equal((await store.run(tx => tx.list("deliveries")))[0].status, "queued");
  await sample(60);
  assert.equal((await store.run(tx => tx.list("incidents")))[0].status, "resolved");
  assert.equal((await store.run(tx => tx.list("deliveries")))[0].status, "cancelled");
});

test("delivery rechecks key revocation and source policy after a restart", async t => {
  const { store, file } = await local(t);
  const { api, route, admin, key } = await setup(t, store);
  await route();
  const submitted = await api("/events", { ...fire, notify: true, routeTags: ["ops"] });
  assert.equal(submitted.json().notification.queuedCount, 1);
  const job = (await admin("/deliveries")).items[0];
  await admin("/keys/" + key.id + "/revoke", {});
  const restarted = new AlertStore(null, file);
  await restarted.init();
  await deliver(restarted, options, job.id, async () => assert.fail("revoked key sent a notification"));
  assert.equal((await restarted.run(tx => tx.get("deliveries", job.id)))?.status, "cancelled");
});

test("deferred repeats obey cooldown and notify false cancels them", async t => {
  const { store } = await local(t);
  const { api, route, admin } = await setup(t, store);
  const notifyOn = ["firing", "repeat", "resolved"];
  await route({ notifyOn, repeatIntervalSeconds: 60 });
  const incidentId = (await api("/events", { ...fire, notify: true, notifyOn })).json().incidentId;
  const job = (await admin("/deliveries")).items[0];
  const now = new Date().toISOString();
  await deliver(store, options, job.id, async () => ({ ok: true, retryable: false, code: "accepted" }), () => now);
  await store.run(tx => scan(tx, options, after(now, 61)));
  const deferred = (await admin("/deliveries")).items[0];
  assert.equal(deferred.status, "deferred");
  assert.equal(deferred.nextAttemptAt, after(now, 900));
  await api("/events", { action: "update", eventId: "off", incidentId, notify: false });
  await deliver(store, options, deferred.id, async () => assert.fail("caller opted out"), () => after(now, 901));
  assert.equal((await admin("/deliveries/" + deferred.id)).status, "cancelled");
  const end = (await api("/events", { action: "resolve", incidentId, eventId: "end" })).json();
  assert.equal(end.notification.reason, "caller_disabled");
  const timeline = "/incidents/" + incidentId + "/events?limit=1";
  const first = (await api(timeline)).json();
  const next = (await api(timeline + "&cursor=" + first.nextCursor)).json();
  assert.equal(first.items[0].revision, next.items[0].revision + 1);
});

test("an expired worker lease cannot replace the reclaimed delivery result", async t => {
  const { store } = await local(t);
  const { api, route, admin } = await setup(t, store);
  await route();
  await api("/events", { ...fire, notify: true });
  const job = (await admin("/deliveries")).items[0];
  await deliver(store, options, job.id, async () => {
    await deliver(store, options, job.id, async () => ({ ok: true, retryable: false, code: "ok" }),
      () => after(new Date().toISOString(), 120));
    return { ok: false, retryable: false, code: "expired" };
  });
  const final = await admin("/deliveries/" + job.id);
  assert.equal(final.status, "delivered");
  assert.equal(final.attempts, 2);
});

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { Quotas } from "./limits.js";
import { sourceSchema, issue, keySchema } from "./model.js";

for (const shared of [false, true]) test(shared ? "atomic Redis budgets" : "local budgets", { skip: shared && !process.env.REDIS_TEST_URL }, async t => {
  let redis: Redis | null = null;
  if (shared) {
    const url = new URL(process.env.REDIS_TEST_URL!);
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.pathname, "/15");
    redis = new Redis(url.href, { lazyConnect: true });
    t.after(() => redis?.disconnect());
    await redis.connect();
  }
  const now = new Date().toISOString();
  const source = { ...sourceSchema.parse({ slug: "a", displayName: "test", limits: { eventsPerMinute: 3 } }), id: randomUUID(), createdAt: now };
  const principal = { source, key: issue(source.id, keySchema.parse({ name: "test", scopes: ["alerts:write"] }), randomUUID(), now).key };
  const q = new Quotas(redis, randomUUID());
  await q.debit(principal, 2, true);
  await assert.rejects(q.debit(principal, 2, true), /rate_limited/);
  await q.debit(principal, 1, true);
  assert.equal(q.degraded, false);
});

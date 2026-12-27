import type Redis from "ioredis";
import { check, type Principal } from "./model.js";

// Check all budgets before debiting either. Keep the source and key in the
// same Redis hash slot, and charge every item even in a partial batch.
const consume = `
local balances = {}
local t = redis.call("TIME")
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
for n,key in ipairs(KEYS) do
  local old = redis.call("HMGET",key,"tokens","at")
  local cap = tonumber(ARGV[2*n])
  local rate = tonumber(ARGV[2*n+1])
  local elapsed = math.max(0,now-(tonumber(old[2]) or now))
  local value = math.min(cap,(tonumber(old[1]) or cap)+elapsed*rate/60000)
  if value < tonumber(ARGV[1]) then return 0 end
  balances[n] = value-tonumber(ARGV[1])
end
for n,key in ipairs(KEYS) do
  redis.call("HSET",key,"tokens",balances[n],"at",now)
  redis.call("PEXPIRE",key,120000)
end
return 1
`;
export class Quotas {
  private buckets = new Map<string, { tokens: number; at: number; }>();
  degraded = false;
  constructor(private redis: Redis | null, private namespace: string) { }
  async debit(p: Principal, cost: number, write: boolean) {
    const prefix = this.namespace + ":alerts:v1:{" + p.source.id + "}:";
    const budgets: [string, number, number][] = write ? [
      [prefix + "source", p.source.limits.eventsPerMinute, p.source.limits.eventsPerMinute],
      [prefix + p.key.id, Math.max(60, cost), 300]
    ] : [[prefix + "read:" + p.key.id, 120, 120]];
    if (this.redis) {
      let allowed;
      try {
        if (this.redis.status !== "ready") throw new Error("redis_unavailable");
        allowed = await this.redis.eval(consume, budgets.length, ...budgets.map(b => b[0]), cost, ...budgets.flatMap(b => b.slice(1)));
        this.degraded = false;
      } catch { this.degraded = true; }
      if (!this.degraded) return check(allowed === 1, 429, "rate_limited");
    }
    const now = Date.now();
    const updates = budgets.map(([id, capacity, rate]) => {
      const old = this.buckets.get(id);
      const tokens = old ? Math.min(capacity, old.tokens + Math.max(0, now - old.at) * rate / (this.degraded ? 120000 : 60000)) : capacity;
      check(tokens >= cost, 429, "rate_limited");
      return { id, tokens: tokens - cost, at: now };
    });
    for (const item of updates) this.buckets.set(item.id, item);
    if (this.buckets.size > 2048) for (const [id, b] of this.buckets) if (now - b.at > 120000) this.buckets.delete(id);
  }
}

// A separate instance of the actual Hub for each simulator/test target.
// Usage after building @dsc/server and @dsc/shared:
// node ios/scripts/test-hub.mjs <Loopback.json> <marker> unit|ui
import { randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHubContractPayload } from "../../apps/server/dist/apps/server/src/hub-contract-fixtures.js";

const [, , file, completion, suite] = process.argv;
if (!file || !completion || !["unit", "ui"].includes(suite)) throw Error("Invalid test Hub arguments");
const fixture = resolve(file);
const marker = resolve(completion);
if (existsSync(fixture) || existsSync(marker)) throw Error("Refusing to overwrite test inputs or markers");
const sandbox = mkdtempSync(join(dirname(marker), "hub-"));
const deviceID = "iOS-Bridge";
// Keep the disposable input on one software keyboard layout. Switching
// repeatedly between digits and letters can drop keystrokes on a cold iPad.
const accessKey = Array.from(randomBytes(18), byte =>
  String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))
).join("");
let ownsFixture = false;
process.once("exit", () => {
  if (ownsFixture && existsSync(fixture)) unlinkSync(fixture);
  process.chdir(dirname(sandbox));
  rmSync(sandbox, { recursive: true });
});

// The Hub reads .env and keeps fallback state relative to cwd. Isolate both,
// never inheriting production databases, secrets, remote feeds or deployment settings.
process.chdir(sandbox);
process.env = {
  NODE_ENV: "test",
  SERVER_HOST: "127.0.0.1",
  SERVER_PORT: "0",
  SESSION_SECRET: randomBytes(32).toString("hex"),
  ACCESS_KEY: accessKey,
  SESSION_COOKIE_SECURE: "false",
  DSC_HEARTBEAT_TIMEOUT_MS: "3600000",
  DSC_RELEASE_API_URL: "http://127.0.0.1:1/disabled"
};

const expected = new Set(["login", "session", "list", "metrics", "traffic", "logout"]);
if (suite === "unit") {
  for (const step of ["conditional", "unauthorized"]) expected.add(step);
}
let hub;
const initialization = channel("fastify.initialization");
const observe = ({ fastify }) => {
  hub = fastify;
  hub.log.level = "silent";
  if (suite === "ui") {
    // Ingestion timestamps alone cannot make a freshly received agent offline.
    // Append stable directory-only records to the UI fixture, including a
    // missing timestamp. Conditional responses reuse this exact same list.
    let offline;
    let sequence = 0;
    const live = "/api/devices/" + deviceID + "/live";
    hub.addHook("onSend", async (request, reply, payload) => {
      // Only the UI suite substitutes the absent agent. Let the Hub perform
      // authentication, and never turn a general network/permission failure into success.
      if (request.url === live && reply.statusCode === 200) {
        return JSON.stringify({ state: "ready", sessionId: "fixture", capabilities: ["processes"] });
      }
      if (request.url === live + "/processes" && reply.statusCode === 503 &&
          typeof payload === "string" && JSON.parse(payload).error === "device_not_connected") {
        const receivedAt = new Date().toISOString();
        reply.code(200);
        return JSON.stringify({
          deviceId: deviceID, topic: "processes", sessionId: "fixture", requestId: String(++sequence), receivedAt,
          data: { observedAt: receivedAt, cpuScale: "host", memoryKind: "rss", totalCount: 0, truncated: false, items: [] }
        });
      }
      if (request.url === "/api/instances" && reply.statusCode === 200 && typeof payload === "string") {
        // Start ages on first use, even when the simulator took minutes to boot.
        const now = Date.now();
        offline ??= [now - 10_000, now - 2 * 86_400_000, null].map((time, index) => ({
          deviceId: "sleep-" + index, hostname: "Station " + index, os: "linux", status: "offline",
          lastSeenAt: time === null ? null : new Date(time).toISOString()
        }));
        return JSON.stringify([...JSON.parse(payload), ...offline]);
      }
      return payload;
    });
  }
  // Simulator cold boots can outlast the 5m history window. Unit tests use a single
  // fresh point for conditional reads. The UI suite also exercises a gap and a trend.
  let lastSeed = 0;
  hub.addHook("onRequest", async (request) => {
    const now = Date.now();
    const login = request.url === "/api/auth/login";
    // Keep the online fixture inside the five-minute window on slow simulators.
    const refresh = suite === "ui" && request.url === "/api/instances" && lastSeed && now - lastSeed >= 60_000;
    if (!login && !refresh) return;
    lastSeed = now;
    for (let index = login && suite === "ui" ? 69 : 0; index >= 0; index--) {
      if ((index >= 9 && index <= 12) || (index >= 52 && index <= 56)) continue;
      const age = index <= 25 ? index * 10_000 : (index - 20) * 60_000;
      const payload = createHubContractPayload({ deviceId: deviceID, timestamp: now - age });
      if (suite === "ui") {
        payload.networkRate.totalRxBytes += (69 - index) * 2_000_000;
        payload.networkRate.totalTxBytes += (69 - index) * 500_000;
      }
      payload.cpuUsagePercent = index === 0 ? 99 : Math.round(50 + 28 * Math.sin(index / 3));
      payload.memory.usedBytes += Math.round(Math.cos(index / 4) * 1024 ** 3);
      if (suite === "ui" && index === 0) payload.memory.usedBytes = Math.floor(payload.memory.totalBytes * 0.92);
      const result = await hub.inject({
        method: "POST",
        url: "/api/agent/ingest",
        headers: { Authorization: "Bearer " + accessKey },
        payload
      });
      if (result.statusCode !== 200 || !result.json().ok) throw Error("Seed failed");
    }
  });
  hub.addHook("onResponse", async (request, reply) => {
    if (!expected.size) return;
    const path = request.url.split("?")[0];
    const status = reply.statusCode;
    const cookie = String(reply.getHeader("set-cookie") ?? "");
    if (path !== "/api/agent/ingest") console.log(suite, request.routeOptions.url, status);
    if (path === "/api/auth/login" && status === 200 && cookie.includes("dsc_session=")) expected.delete("login");
    if (path === "/api/auth/session" && status === 200) expected.delete("session");
    if (path === "/api/instances") {
      if (status === 200 && reply.getHeader("etag")) expected.delete("list");
      if (status === 304 && request.headers["if-none-match"]) expected.delete("conditional");
      if (status === 401 && !expected.has("logout") && !request.headers.cookie) expected.delete("unauthorized");
    }
    if (path === "/api/devices/" + deviceID + "/metrics" && status === 200) expected.delete("metrics");
    if (path === "/api/devices/" + deviceID + "/traffic-calendar" && status === 200) expected.delete("traffic");
    if (path === "/api/auth/logout" && status === 200 && /dsc_session=;/.test(cookie)) expected.delete("logout");
    if (!expected.size) writeFileSync(marker, suite + " contract observed\n", { flag: "wx" });
  });
};
initialization.subscribe(observe);
await import("../../apps/server/dist/apps/server/src/index.js");
initialization.unsubscribe(observe);

try {
  const address = hub.server.address();
  if (address.address !== "127.0.0.1" || !address.port) throw Error("Unexpected test listener");
  const baseURL = "http://127.0.0.1:" + address.port;
  const ready = await fetch(baseURL + "/api/health/readiness");
  if (!ready.ok || (await ready.json()).status !== "ready") throw Error("Hub not ready");
  writeFileSync(fixture, JSON.stringify({ baseURL, deviceID, accessKey }), { flag: "wx", mode: 0o600 });
  ownsFixture = true;
  console.log("Isolated " + suite + " Hub ready");
} catch {
  console.error("Could not prepare isolated " + suite + " Hub");
  process.exit(1);
}

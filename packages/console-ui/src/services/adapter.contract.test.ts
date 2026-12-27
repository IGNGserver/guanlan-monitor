import assert from "node:assert/strict";
import test from "node:test";
import type { ConsoleAdapter } from "./adapter.ts";
import { DESKTOP_CAPABILITIES, WEB_CAPABILITIES, emptyConsoleSnapshot } from "./adapter.ts";
import { fieldsFor, payload, type Operation } from "../workspace/pages/alerts/adminForms.ts";
import { MockConsoleAdapter } from "./mockAdapter.ts";
function assertSnapshotContract(snapshot: Awaited<ReturnType<ConsoleAdapter["getSnapshot"]>>) {
  assert.equal(typeof snapshot.generatedAt, "string");
  assert.ok(["empty", "live", "cache"].includes(snapshot.source));
  assert.equal(typeof snapshot.cache.available, "boolean");
  assert.equal(typeof snapshot.session.authenticated, "boolean");
  assert.ok(Array.isArray(snapshot.devices));
  assert.ok("selectedDeviceId" in snapshot);
  assert.ok("metrics" in snapshot);
  assert.ok("overviewMetrics" in snapshot);
  assert.ok("trafficCalendar" in snapshot);
  assert.ok("update" in snapshot);
  assert.ok("startup" in snapshot);
}

test("platform capabilities keep Web and Electron responsibilities explicit", () => {
  assert.equal(WEB_CAPABILITIES.canManageLocalAgent, false);
  assert.equal(WEB_CAPABILITIES.canControlNativeWindow, false);
  assert.equal(WEB_CAPABILITIES.canChangeStartupSettings, false);
  assert.equal(WEB_CAPABILITIES.canChooseUpdateChannel, true);
  assert.equal(WEB_CAPABILITIES.requiresAuthentication, true);
  assert.equal(DESKTOP_CAPABILITIES.canManageLocalAgent, true);
  assert.equal(DESKTOP_CAPABILITIES.canControlNativeWindow, true);
  assert.equal(DESKTOP_CAPABILITIES.requiresAuthentication, false);
  // The two shells must not claim the same freshness: only the browser has a
  // push channel, so only it may label live data "推送更新".
  assert.equal(WEB_CAPABILITIES.liveDataTransport, "push");
  assert.equal(DESKTOP_CAPABILITIES.liveDataTransport, "poll");
  assertSnapshotContract(emptyConsoleSnapshot());
});

test("MockConsoleAdapter satisfies the shared read, session, and fleet contract", async () => {
  const adapter: ConsoleAdapter = new MockConsoleAdapter();
  assert.deepEqual(adapter.capabilities, WEB_CAPABILITIES);

  const initial = await adapter.getSnapshot();
  assertSnapshotContract(initial);
  assert.equal(initial.session.authenticated, false);

  const loggedIn = await adapter.login("contract-test-key");
  assertSnapshotContract(loggedIn);
  assert.equal(loggedIn.session.authenticated, true);
  assert.equal(loggedIn.session.accessKeyConfigured, true);
  const channel = await adapter.updateStartupSettings!({ updateChannel: "stable" });
  assert.equal(channel.startup.updateChannel, "stable");

  const loggedOut = await adapter.logout();
  assertSnapshotContract(loggedOut);
  assert.equal(loggedOut.session.authenticated, false);
});

test("alert management builds a strict channel payload and excludes reauthentication", () => {
  const op: Operation = { title: "", fields: "channels", method: "POST", path: "channels" };
  const fields = fieldsFor(op, "webhook", false, false, {});
  const form = new FormData();
  form.set("name", "monitor");
  form.set("kind", "webhook");
  form.set("enabled", "true");
  form.set("config.url", "https://example.invalid");
  form.set("reauth", "ignored");
  form.set("config.user", "ignored");
  assert.deepEqual(payload(fields, form), {
    name: "monitor", kind: "webhook", enabled: true, config: { url: "https://example.invalid", include: [] }
  });
  const update = fieldsFor({ ...op, method: "PUT", initial: { id: "test" } }, "webhook", false, false, {});
  assert.deepEqual(payload(update, form), { name: "monitor", kind: "webhook", enabled: true });
});

test("alert route editor preserves cooldown, quiet hours and multiselects", () => {
  const op: Operation = { title: "", fields: "routes", method: "POST", path: "routes" };
  const form = new FormData();
  for (const [key, value] of Object.entries({
    name: "ops", priority: "2", cooldownSeconds: "900", maxRepeats: "2", "match.services": "a, b",
    "quietHours.enabled": "true", "quietHours.timezone": "Asia/Shanghai", "quietHours.days": "1,2",
    "quietHours.start": "22:00", "quietHours.end": "06:00", "quietHours.mode": "defer"
  })) form.set(key, value);
  form.append("channels", "one");
  form.append("channels", "two");
  const route = payload(fieldsFor(op, "", false, true, {}), form);
  assert.deepEqual(route.channels, ["one", "two"]);
  assert.equal(route.cooldownSeconds, 900);
  assert.deepEqual(route.match, { services: ["a", "b"] });
  assert.deepEqual(route.quietHours, {
    enabled: true, timezone: "Asia/Shanghai", days: [1, 2], start: "22:00", end: "06:00", mode: "defer"
  });
  form.set("quietHours.enabled", "false");
  assert.equal(payload(fieldsFor(op, "", false, false, {}), form).quietHours, undefined);
});

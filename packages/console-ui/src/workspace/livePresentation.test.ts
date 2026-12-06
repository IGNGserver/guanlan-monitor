import test from "node:test";
import assert from "node:assert/strict";
import {
  acceptsLiveSnapshot,
  containerHealth,
  containerRates,
  containerStateLabel,
  describeLiveError,
  groupContainers,
  holdOrder,
  isContainerGroupOpen,
  isDisconnectedLiveError,
  isGroupDefaultCollapsed,
  isTransientLiveError,
  liveErrorCode,
  liveErrorMessage,
  liveStatus,
  matchesContainer,
  sortContainerGroups,
  sortContainers,
  sortProcesses,
  splitContainerDisplayName,
  splitImageDisplay,
  type ContainerRates
} from "./livePresentation.ts";
import type { LiveContainer, LiveDocker, LiveProcess, LiveSnapshot } from "@dsc/shared";

test("live view refuses an answer for another device, topic or without a session", () => {
  const result: LiveSnapshot = { deviceId: "node", sessionId: "current", requestId: "request", receivedAt: new Date().toISOString(), topic: "processes", data: { observedAt: new Date().toISOString(), cpuScale: "host", memoryKind: "rss", totalCount: 0, truncated: false, items: [] } };
  assert.equal(acceptsLiveSnapshot(result, "node", "processes"), true);
  assert.equal(acceptsLiveSnapshot(result, "other", "processes"), false);
  assert.equal(acceptsLiveSnapshot(result, "node", "docker"), false);
  assert.equal(acceptsLiveSnapshot({ ...result, sessionId: "" }, "node", "processes"), false);
});

test("error codes are read from Hub, IPC and API error shapes and classified", () => {
  assert.equal(liveErrorCode(new Error("Error invoking remote method 'dsc:read-live': Error: hub_504:device_ack_timeout")), "device_ack_timeout");
  assert.equal(liveErrorCode(new Error("api_error:502")), null);
  assert.equal(isTransientLiveError(new Error("collection_busy")), true);
  assert.equal(isTransientLiveError(new Error("hub_502:invalid_result")), true);
  assert.equal(isTransientLiveError(new Error("docker_permission_denied")), false, "a permission change must not keep showing old containers");
  assert.equal(isTransientLiveError(new Error("device_disconnected")), false);
  assert.equal(isDisconnectedLiveError(new Error("hub_503:device_not_connected")), true);
  assert.equal(isDisconnectedLiveError(new Error("query_expired")), false);
  assert.match(liveErrorMessage(new Error("live_view_hidden")), /窗口隐藏/);
});

test("container rates come from consecutive snapshots of one Engine and never go negative", () => {
  const container = (patch: Partial<LiveContainer>): LiveContainer => ({ id: "c1", name: "c1", image: "i", state: "running", status: "Up", project: null, cpuPercent: null, memoryBytes: null, memoryLimitBytes: null, networkRxBytes: 1000, networkTxBytes: 500, blockReadBytes: null, blockWriteBytes: 0, ...patch });
  const snapshot = (at: string, items: LiveContainer[], engineId = "engine"): LiveDocker => ({ observedAt: at, engineId, totalCount: items.length, truncated: false, items });
  const first = snapshot("2026-10-16T00:00:00.000Z", [container({})]);
  assert.equal(containerRates(null, first).get("c1")?.networkRx, null, "the first snapshot has no rate");
  const second = snapshot("2026-10-16T00:00:02.000Z", [container({ networkRxBytes: 3000, networkTxBytes: 100, blockWriteBytes: 4096 })]);
  const rates = containerRates(first, second).get("c1");
  assert.equal(rates?.networkRx, 1000);
  assert.equal(rates?.networkTx, null, "a counter that went backwards (restart) is not a negative rate");
  assert.equal(rates?.blockRead, null);
  assert.equal(rates?.blockWrite, 2048);
  assert.equal(containerRates(first, { ...second, engineId: "other" }).get("c1")?.networkRx, null, "rates never cross Engines");
});

test("unavailable Docker is not presented as an empty container list", () => {
  assert.match(liveErrorMessage(new Error("hub_502:docker_permission_denied")), /不代表没有容器/);
  assert.match(liveErrorMessage(new Error("device_ack_timeout")), /未确认收到/);
  assert.match(liveErrorMessage(new Error("device_response_timeout")), /已接收/);
});

test("every failure has a short title and keeps the sentence that says what it does not mean", () => {
  const denied = describeLiveError(new Error("hub_502:docker_permission_denied"));
  assert.equal(denied.title, "没有 Docker 读取权限");
  assert.match(denied.detail, /不代表没有容器/);
  assert.equal(denied.transient, false);
  assert.equal(describeLiveError(new Error("collection_busy")).transient, true);
  const unknown = describeLiveError(new Error("api_error:500"));
  assert.equal(unknown.title, "查询未完成");
  assert.match(unknown.detail, /不会用历史缓存替代/);
});

test("the status pill only claims live for a confirmed, unexpired result", () => {
  const busy = describeLiveError(new Error("collection_busy"));
  const gone = describeLiveError(new Error("device_not_connected"));
  assert.deepEqual(liveStatus({ paused: false, hasResult: false, expired: false, failure: null, ageSeconds: 0 }), { tone: "connecting", label: "正在连接设备" });
  assert.deepEqual(liveStatus({ paused: false, hasResult: true, expired: false, failure: null, ageSeconds: 0 }), { tone: "live", label: "实时 · 刚刚" });
  assert.deepEqual(liveStatus({ paused: false, hasResult: true, expired: false, failure: null, ageSeconds: 4 }), { tone: "live", label: "实时 · 4 秒前" });
  assert.deepEqual(liveStatus({ paused: false, hasResult: true, expired: false, failure: busy, ageSeconds: 3 }), { tone: "stale", label: "设备繁忙 · 显示 3 秒前的结果" });
  assert.equal(liveStatus({ paused: false, hasResult: true, expired: true, failure: null, ageSeconds: 9 }).tone, "stale", "an expired result is never live");
  assert.deepEqual(liveStatus({ paused: false, hasResult: false, expired: false, failure: gone, ageSeconds: 0 }), { tone: "unavailable", label: "设备未连接" });
  assert.equal(liveStatus({ paused: true, hasResult: true, expired: false, failure: null, ageSeconds: 30 }).tone, "paused", "pausing wins over every other state");
});

test("containers are read as fine, needing attention, or not running", () => {
  assert.equal(containerHealth({ state: "running", status: "Up 3 days (healthy)" }), "running");
  assert.equal(containerHealth({ state: "running", status: "Up 3 days (unhealthy)" }), "problem", "unhealthy is running but is what the reader came for");
  assert.equal(containerHealth({ state: "restarting", status: "Restarting (1) 5 seconds ago" }), "problem");
  assert.equal(containerHealth({ state: "exited", status: "Exited (0) 2 days ago" }), "stopped");
  assert.equal(containerStateLabel({ state: "running", status: "Up (unhealthy)" }), "不健康");
  assert.equal(containerStateLabel({ state: "exited", status: "Exited (0)" }), "已停止");
  assert.equal(containerStateLabel({ state: "weird", status: "" }), "weird", "an unknown Engine state is shown as reported");
});

test("containers group by Compose project with totals of what was read", () => {
  const container = (id: string, project: string | null, cpuPercent: number | null, memoryBytes: number | null, patch: Partial<LiveContainer> = {}): LiveContainer => ({
    id,
    name: id,
    image: "i",
    state: "running",
    status: "Up",
    project,
    cpuPercent,
    memoryBytes,
    memoryLimitBytes: null,
    networkRxBytes: null,
    networkTxBytes: null,
    blockReadBytes: null,
    blockWriteBytes: null,
    ...patch
  });
  const rates = new Map<string, ContainerRates>([
    ["b", { networkRx: 120, networkTx: 40, blockRead: null, blockWrite: 10 }],
    ["d", { networkRx: 80, networkTx: null, blockRead: null, blockWrite: 25 }]
  ]);
  const groups = groupContainers(
    [
      container("a", null, 1, 10),
      container("b", "web", 2, null),
      container("c", "app", null, null, { state: "exited", status: "Exited (0)" }),
      container("d", "web", 3, 5),
      container("e", "web", null, null, { state: "running", status: "Up (unhealthy)" })
    ],
    rates
  );
  assert.deepEqual(groups.map((group) => group.project), ["app", "web", null], "named projects first, unassigned last");
  assert.equal(groups[0].cpuPercent, null, "nothing read is not zero");
  assert.equal(groups[0].tone, "stopped");
  assert.equal(isGroupDefaultCollapsed(groups[0]), true, "all-stopped Compose stacks collapse by default");
  assert.equal(groups[1].cpuPercent, 5);
  assert.equal(groups[1].memoryBytes, 5);
  assert.equal(groups[1].runningCount, 2);
  assert.equal(groups[1].problemCount, 1);
  assert.equal(groups[1].tone, "problem");
  assert.equal(groups[1].partialStats, true, "unsampled running member flags partial totals");
  assert.equal(groups[1].networkRxRate, 200);
  assert.equal(groups[1].networkTxRate, 40);
  assert.equal(groups[1].blockReadRate, null);
  assert.equal(groups[1].blockWriteRate, 35);
  assert.equal(isGroupDefaultCollapsed(groups[1]), false, "problem stacks never collapse by default");
  assert.equal(isGroupDefaultCollapsed(groups[2]), false, "standalone section is not default-collapsed");
});

test("container group open state honours search expansion without discarding manual toggles", () => {
  const stoppedStack = { key: "project:backup", project: "backup", runningCount: 0, problemCount: 0 };
  const activeStack = { key: "project:media", project: "media", runningCount: 2, problemCount: 0 };
  const toggles = new Map<string, boolean>([["project:media", false]]);
  assert.equal(isContainerGroupOpen(stoppedStack, toggles, false), false);
  assert.equal(isContainerGroupOpen(activeStack, toggles, false), false, "manual collapse overrides default open");
  assert.equal(isContainerGroupOpen(stoppedStack, toggles, true), true, "search temporarily opens stopped stack");
  assert.equal(isContainerGroupOpen(activeStack, toggles, true), true, "search temporarily opens collapsed stack");
  toggles.set("project:backup", true);
  assert.equal(isContainerGroupOpen(stoppedStack, toggles, false), true, "manual open overrides default collapse");
});

test("Compose group and container sorting prioritizes problems, keeps unknown metrics last and standalone last", () => {
  const container = (id: string, name: string, project: string | null, patch: Partial<LiveContainer> = {}): LiveContainer => ({
    id,
    name,
    image: "img:1",
    state: "running",
    status: "Up",
    project,
    cpuPercent: null,
    memoryBytes: null,
    memoryLimitBytes: null,
    networkRxBytes: null,
    networkTxBytes: null,
    blockReadBytes: null,
    blockWriteBytes: null,
    ...patch
  });
  const items = [
    container("1", "z-ok", "alpha", { cpuPercent: 5, memoryBytes: 100 }),
    container("2", "a-stopped", "alpha", { state: "exited", status: "Exited (0)" }),
    container("3", "m-bad", "alpha", { state: "restarting", status: "Restarting", cpuPercent: 1 })
  ];
  assert.deepEqual(sortContainers(items, "smart").map((item) => item.id), ["3", "1", "2"]);
  assert.deepEqual(sortContainers(items, "cpu").map((item) => item.id), ["1", "3", "2"]);
  assert.deepEqual(sortContainers(items, "name").map((item) => item.id), ["2", "3", "1"]);

  const groups = groupContainers([
    container("1", "solo", null, { cpuPercent: 99 }),
    container("2", "z-ok", "zebra", { state: "running", cpuPercent: 2, memoryBytes: 500 }),
    container("3", "cold", "archive", { state: "exited", status: "Exited (0)" }),
    container("4", "bad", "media", { state: "running", status: "Up (unhealthy)", cpuPercent: 10, memoryBytes: 200 })
  ]);
  assert.deepEqual(sortContainerGroups(groups, "smart").map((group) => group.project), ["media", "zebra", "archive", null]);
  assert.deepEqual(sortContainerGroups(groups, "cpu").map((group) => group.project), ["media", "zebra", "archive", null]);
  assert.deepEqual(sortContainerGroups(groups, "memory").map((group) => group.project), ["zebra", "media", "archive", null]);
  assert.deepEqual(sortContainerGroups(groups, "name").map((group) => group.project), ["archive", "media", "zebra", null]);
});

test("container display name dimming and image splitting preserve exact text without loss", () => {
  assert.deepEqual(splitContainerDisplayName("guanlan-hub-1", "guanlan"), { prefix: "guanlan-", primary: "hub-1" });
  assert.deepEqual(splitContainerDisplayName("media_jellyfin_1", "media"), { prefix: "media_", primary: "jellyfin_1" });
  assert.deepEqual(splitContainerDisplayName("custom-name", "guanlan"), { prefix: null, primary: "custom-name" });
  assert.deepEqual(splitContainerDisplayName("guanlan-", "guanlan"), { prefix: null, primary: "guanlan-" });
  assert.deepEqual(splitContainerDisplayName("watchtower", null), { prefix: null, primary: "watchtower" });

  assert.deepEqual(splitImageDisplay("ghcr.io/igngserver/guanlan-hub:v3.0.181"), { namespace: "ghcr.io/igngserver/", name: "guanlan-hub", tag: "v3.0.181" });
  assert.deepEqual(splitImageDisplay("localhost:5000/my-app"), { namespace: "localhost:5000/", name: "my-app", tag: null });
  assert.deepEqual(splitImageDisplay("mysql:8.4"), { namespace: null, name: "mysql", tag: "8.4" });
  assert.deepEqual(splitImageDisplay("sha256:abcdef123456"), { namespace: null, name: "sha256:abcdef123456", tag: null });
  assert.deepEqual(splitImageDisplay("repo/app@sha256:1234"), { namespace: "repo/", name: "app", tag: "@sha256:1234" });

  const sample: LiveContainer = { id: "abcdef1234567890", name: "guanlan-redis-1", image: "redis:7-alpine", state: "running", status: "Up", project: "guanlan", cpuPercent: null, memoryBytes: null, memoryLimitBytes: null, networkRxBytes: null, networkTxBytes: null, blockReadBytes: null, blockWriteBytes: null };
  assert.equal(matchesContainer(sample, "guanlan"), true);
  assert.equal(matchesContainer(sample, "alpine"), true);
  assert.equal(matchesContainer(sample, "abcdef12"), true);
  assert.equal(matchesContainer(sample, "postgres"), false);
});

test("process sorting keeps unknown values last and ties stable", () => {
  const process = (pid: number, cpuPercent: number | null, gpuPercent: number | null = null, diskRead: number | null = null, diskWrite: number | null = null): LiveProcess => ({ id: String(pid), pid, parentPid: null, name: `p${pid}`, startedAt: null, cpuPercent, gpuPercent, memoryBytes: null, threads: null, status: null, diskReadBytesPerSec: diskRead, diskWriteBytesPerSec: diskWrite });
  const items = [process(3, null), process(1, 5), process(2, 9), process(4, 5)];
  assert.deepEqual(sortProcesses(items, "cpu", true).map((item) => item.pid), [2, 1, 4, 3]);
  assert.deepEqual(sortProcesses(items, "cpu", false).map((item) => item.pid), [1, 4, 2, 3], "missing CPU is not the smallest");
  assert.deepEqual(sortProcesses(items, "pid", false).map((item) => item.pid), [1, 2, 3, 4]);
  assert.deepEqual(sortProcesses([process(1, null, null), process(2, null, 60), process(3, null, 10)], "gpu", true).map((item) => item.pid), [2, 3, 1]);
  // Disk sorts by read + write; a process with neither direction read is unknown, not idle.
  assert.deepEqual(sortProcesses([process(1, null, null), process(2, null, null, 100, null), process(3, null, null, 0, 0), process(4, null, null, 50, 80)], "disk", true).map((item) => item.pid), [4, 2, 3, 1]);
});

test("a held order keeps positions, appends newcomers and drops what left", () => {
  assert.deepEqual(holdOrder(["a", "b", "c"], ["c", "d", "a"]), ["a", "c", "d"]);
  assert.deepEqual(holdOrder([], ["x", "y"]), ["x", "y"]);
});

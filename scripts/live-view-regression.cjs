const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const { fixtureDevices, overviewMetrics, metricFixture } = require("./fixtures/web-console.cjs");

const baseUrl = process.argv[2] ?? "http://127.0.0.1:3000";
const output = path.resolve(process.argv[3] ?? "artifacts/live-view");
fs.mkdirSync(output, { recursive: true });

async function run() {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await context.addInitScript(() => localStorage.setItem("dsc-web-layout", "desktop"));
    let connected = true;
    let dockerMode = "denied";
    let calls = 0;
    let resets = 0;
    let conflictAt = null;
    const topics = [];
    await context.route("**/socket.io/**", (route) => route.abort());
    await context.route("**/api/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      let status = 200, body = {};
      if (pathname.includes("/live")) {
        calls++;
        const topic = pathname.split("/")[5];
        if (topic === "reset" && route.request().method() === "POST") { resets++; conflictAt = null; body = { ok: true }; }
        else if (!topic) body = { state: connected ? "ready" : "disconnected", sessionId: connected ? "fixture-session" : null, capabilities: ["metrics", "processes", "docker"], connectedAt: new Date().toISOString(), identityConflictAt: connected ? null : conflictAt };
        else if (!connected) { status = 503; body = { error: "device_not_connected" }; }
        else {
          topics.push(topic);
          let data;
          if (topic === "metrics") data = { observedAt: new Date().toISOString(), cpuPercent: 12.5, memoryUsedBytes: 2048, memoryTotalBytes: 4096, diskReadBytesPerSec: 100, diskWriteBytesPerSec: null, networkRxBytesPerSec: 300, networkTxBytesPerSec: 400 };
          if (topic === "processes") data = { observedAt: new Date().toISOString(), cpuScale: "host", memoryKind: "rss", totalCount: 1, truncated: false, items: [{ id: "fixture:42:100", pid: 42, parentPid: 1, name: "fixture-process", startedAt: new Date().toISOString(), cpuPercent: null, memoryBytes: null, threads: null, status: null }] };
          if (topic === "docker" && dockerMode === "denied") { status = 502; body = { error: "docker_permission_denied" }; }
          else {
            if (topic === "docker") {
              const items = dockerMode === "grouped" ? [
                { id: "aaa111222333444", name: "guanlan-hub-1", image: "ghcr.io/igngserver/guanlan-hub:3.0.181", state: "running", status: "Up 2 hours (unhealthy)", project: "guanlan", cpuPercent: 11.2, memoryBytes: 512 * 1024 * 1024, memoryLimitBytes: 2 * 1024 * 1024 * 1024, networkRxBytes: 4096, networkTxBytes: 2048, blockReadBytes: 1024, blockWriteBytes: 2048 },
                { id: "bbb111222333444", name: "guanlan-mysql-1", image: "mysql:8.4", state: "running", status: "Up 14 days", project: "guanlan", cpuPercent: 3.1, memoryBytes: 680 * 1024 * 1024, memoryLimitBytes: null, networkRxBytes: 1024, networkTxBytes: 512, blockReadBytes: 0, blockWriteBytes: 512 },
                { id: "ccc111222333444", name: "backup-job-1", image: "restic/restic:0.17", state: "exited", status: "Exited (0) 2 days ago", project: "backup", cpuPercent: null, memoryBytes: null, memoryLimitBytes: null, networkRxBytes: null, networkTxBytes: null, blockReadBytes: null, blockWriteBytes: null },
                { id: "ddd111222333444", name: "watchtower", image: "containrrr/watchtower:latest", state: "running", status: "Up 21 days", project: null, cpuPercent: 0.2, memoryBytes: 28 * 1024 * 1024, memoryLimitBytes: null, networkRxBytes: 512, networkTxBytes: 256, blockReadBytes: 0, blockWriteBytes: 0 }
              ] : [];
              data = { observedAt: new Date().toISOString(), engineId: "fixture-engine", totalCount: items.length, truncated: false, items, statsCandidates: items.filter((item) => item.state === "running").length, statsRead: items.filter((item) => item.state === "running").length };
            }
            body = { deviceId: fixtureDevices[0].deviceId, sessionId: "fixture-session", requestId: `fixture-${calls}`, receivedAt: new Date().toISOString(), topic, data };
          }
        }
      } else if (pathname === "/api/auth/session") body = { ok: true, issuedAt: "fixture-viewer" };
      else if (pathname === "/api/instances") body = fixtureDevices;
      else if (pathname === "/api/overview/metrics") body = overviewMetrics;
      else if (pathname.endsWith("/metrics")) body = metricFixture(fixtureDevices[0]);
      else if (pathname.endsWith("/traffic-calendar")) body = null;
      await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.goto(`${baseUrl}#device/${fixtureDevices[0].deviceId}`, { waitUntil: "domcontentloaded" });
    await page.locator(".workspace-device-tabs").waitFor({ timeout: 30000 });
    await page.getByText("最近上报状态", { exact: true }).waitFor();
    await page.getByText("与中枢链路", { exact: true }).waitFor();
    await page.waitForTimeout(1300);
    assert.equal(topics.length, 0, "opening a device page must not query the device");
    // 实时 is a range of the overview: the four history cards become live cards.
    await page.getByRole("tab", { name: "实时", exact: true }).click();
    const overview = page.locator("#section-overview");
    await overview.locator(".workspace-live__pill--live").waitFor();
    assert.ok(topics.includes("metrics"));
    assert.match(await overview.locator(".workspace-live__pill").innerText(), /^实时/, "a confirmed result is labelled live");
    await overview.getByRole("heading", { name: "CPU 使用率" }).waitFor();
    await overview.getByRole("button", { name: "暂停", exact: true }).click();
    await overview.locator(".workspace-live__pill--paused").waitFor();
    const pausedAt = topics.length;
    await page.waitForTimeout(1600);
    assert.equal(topics.length, pausedAt, "a paused view must not query the device");
    assert.equal(await overview.locator(".chart-tile").count(), 4, "pausing keeps the last result on screen");
    await overview.getByRole("button", { name: "继续", exact: true }).click();
    await overview.locator(".workspace-live__pill--live").waitFor();
    assert.ok(topics.length > pausedAt, "resuming queries again");
    await page.screenshot({ path: path.join(output, "live-overview.png"), fullPage: true });
    // Processes and containers are device tabs, and part of the link.
    await page.getByRole("tab", { name: "进程", exact: true }).click();
    const panel = page.locator(".workspace-live");
    await panel.getByText("fixture-process", { exact: true }).waitFor();
    assert.match(page.url(), /#device\/[^/]+\/processes$/, "the processes view is linkable");
    assert.equal(await page.locator("#section-overview").count(), 0, "a live tab replaces the history dashboard");
    assert.equal(await panel.locator("tbody tr").first().locator("td").nth(2).innerText(), "—", "missing process CPU must not become zero");
    const pidHeader = panel.locator("th", { has: page.getByRole("button", { name: /^PID/ }) });
    await pidHeader.getByRole("button").click();
    assert.equal(await pidHeader.getAttribute("aria-sort"), "ascending", "a column header sorts the table");
    await page.getByRole("tab", { name: "容器", exact: true }).click();
    await panel.getByText(/没有读取 Docker 的权限/).waitFor();
    assert.equal(await panel.getByText(/本次查询确实没有容器/).count(), 0, "permission denial is not an empty engine");
    dockerMode = "empty";
    await panel.getByText(/本次查询确实没有容器/).waitFor();
    dockerMode = "grouped";
    await panel.getByRole("heading", { name: "Compose 项目" }).waitFor();
    await panel.getByRole("heading", { name: "独立容器" }).waitFor();
    assert.ok(await panel.locator(".live-solo-grid").isVisible(), "standalone containers default to compact card grid on desktop");
    const backupHeader = panel.locator(".live-stack__header", { hasText: "backup" });
    assert.equal(await backupHeader.getAttribute("aria-expanded"), "false", "all-stopped Compose stack collapses by default");
    const guanlanHeader = panel.locator(".live-stack__header", { hasText: "guanlan" });
    assert.equal(await guanlanHeader.getAttribute("aria-expanded"), "true", "problem Compose stack opens by default");
    await page.screenshot({ path: path.join(output, "live-containers.png"), fullPage: true });
    await panel.getByLabel("搜索容器").fill("backup");
    assert.equal(await backupHeader.getAttribute("aria-expanded"), "true", "searching auto-expands matching stopped stack");
    await panel.getByLabel("搜索容器").fill("");
    assert.equal(await backupHeader.getAttribute("aria-expanded"), "false", "clearing search restores default collapsed state");
    connected = false;
    await panel.getByText(/设备没有可用的实时连接/).waitFor();
    assert.equal(await panel.locator("table").count(), 0, "disconnection must remove stale live rows");
    const deviceQueries = topics.length;
    await page.waitForTimeout(1300);
    assert.equal(topics.length, deviceQueries, "disconnected device must not receive a query");
    connected = true;
    await panel.getByRole("heading", { name: "Compose 项目" }).waitFor();
    assert.ok(topics.length > deviceQueries, "the view resumes querying once the channel is ready again");
    connected = false;
    await panel.getByText(/设备没有可用的实时连接/).waitFor();
    conflictAt = new Date().toISOString();
    const resetButton = panel.getByRole("button", { name: "重置实时凭据", exact: true });
    await resetButton.waitFor();
    assert.ok(await panel.getByText(/安装身份与已登记的不一致/).isVisible(), "a refused enrollment is explained");
    await page.screenshot({ path: path.join(output, "live-identity-conflict.png"), fullPage: true });
    page.once("dialog", (dialog) => dialog.accept());
    await resetButton.click();
    await panel.getByText(/已重置/).waitFor();
    assert.equal(resets, 1, "reset is sent once, after confirmation");
    // The next connection poll (one interval later) clears the conflict.
    await resetButton.waitFor({ state: "detached", timeout: 6000 });
    assert.equal(await resetButton.count(), 0, "the reset action disappears once the Hub no longer reports a conflict");
    assert.ok(await panel.getByText(/已重置/).isVisible(), "the confirmation outlives the cleared conflict");
    await page.screenshot({ path: path.join(output, "live-disconnected.png"), fullPage: true });
    // Leaving the live views releases polling: back to 概览, then to a history range.
    connected = true;
    await page.getByRole("tab", { name: "概览", exact: true }).click();
    assert.doesNotMatch(page.url(), /\/(processes|containers)$/, "a history tab drops the live view from the link");
    await page.getByRole("tab", { name: "5 分钟", exact: true }).click();
    await page.waitForTimeout(500);
    const stopped = topics.length;
    await page.waitForTimeout(1600);
    assert.equal(topics.length, stopped, "leaving every live view must release polling");
    await page.goto(`${baseUrl}#device/${fixtureDevices[0].deviceId}/processes`, { waitUntil: "domcontentloaded" });
    await page.locator(".workspace-live").getByText("fixture-process", { exact: true }).waitFor();
    // The other ways in: the command palette and the device directory.
    await page.keyboard.press("/");
    await page.locator(".workspace-command input").fill(`${fixtureDevices[1].hostname} 容器`);
    await page.locator(".workspace-command__item").filter({ hasText: "· 容器" }).first().click();
    await page.waitForURL(new RegExp(`#device/${fixtureDevices[1].deviceId}/containers$`));
    await page.goto(`${baseUrl}#devices`, { waitUntil: "domcontentloaded" });
    const firstRow = page.locator(".guanlan-data-table-row--actionable").first();
    await firstRow.hover();
    await firstRow.getByRole("button", { name: /的进程$/ }).click();
    await page.waitForURL(/\/processes$/);
    await page.locator(".workspace-live").getByText("fixture-process", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    fs.writeFileSync(path.join(output, "report.json"), JSON.stringify({ passed: true, calls, topics, checks: ["page open idle", "live overview range", "pause and resume", "linkable live tabs", "sortable process columns", "palette and directory shortcuts", "process null semantics", "Docker denied vs empty", "disconnected refusal", "reconnect resumes", "identity conflict reset", "collapse cleanup"] }, null, 2));
    console.log("Live view regression: 13 checks passed");
  } finally { await browser.close(); }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });

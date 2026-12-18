import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

function jobBlock(yaml, name) {
  const marker = `\n  ${name}:\n`;
  const start = yaml.indexOf(marker);
  assert.notEqual(start, -1, `missing job ${name}`);
  const rest = yaml.slice(start + marker.length);
  const next = /\n  [A-Za-z0-9_-]+:\n/.exec(`\n${rest}`);
  return next ? rest.slice(0, next.index - 1) : rest;
}

test("release-test keeps full verification before building and atomic publish after all platforms", () => {
  const yaml = read(".github/workflows/release-test.yml");
  assert.match(yaml, /^  verify:\n/m);
  assert.equal(yaml.includes("release-meta-scope.mjs"), false);
  const publish = jobBlock(yaml, "publish");
  assert.match(publish, /^\s*- windows-gui$/m);
  assert.match(publish, /needs\['windows-gui'\]\.result == 'success'/);
  assert.match(publish, /pattern: "\*-release-assets"/);
  assert.match(publish, /files: release-assets\/\*\*\/\*/);
});

test("Windows packaging verifies the shared payload, compresses once, and preserves both asset names", () => {
  const yaml = read(".github/workflows/release-test.yml");
  const windows = jobBlock(yaml, "windows");
  assert.match(windows, /node scripts\/verify-windows-desktop-package\.mjs \$unpacked/);
  assert.equal((windows.match(/Compress-Archive/g) ?? []).length, 1);
  assert.match(windows, /Copy-Item -LiteralPath \$portable -Destination \$update -Force/);
  assert.match(windows, /DeviceStateConsole-Windows-Portable-v\$version\.zip/);
  assert.match(windows, /DeviceStateConsole-Windows-Update-v\$version\.zip/);
  assert.match(windows, /Get-FileHash/);
});

test("Windows GUI acceptance and headless verification both start after the build job", () => {
  const yaml = read(".github/workflows/release-test.yml");
  const gui = jobBlock(yaml, "windows-gui");
  const headless = jobBlock(yaml, "headless-windows");
  assert.match(gui, /needs: windows/);
  assert.match(gui, /Silently install, reinstall and verify Windows GUI setup/);
  assert.match(gui, /Launch installed Release setup and capture Windows evidence/);
  assert.match(gui, /name: windows-gui-release-assets/);
  assert.equal(gui.includes("Compress-Archive"), false);
  assert.match(headless, /needs: windows/);
  assert.equal(headless.includes("needs: windows-gui"), false);
  assert.match(headless, /Install silently with configuration switches/);
});

test("website dispatch cannot fail a published release workflow and block update-feed", () => {
  const yaml = read(".github/workflows/release-test.yml");
  const start = yaml.indexOf("- name: Trigger website deploy");
  assert.notEqual(start, -1, "missing website dispatch step");
  const step = yaml.slice(start);
  assert.match(step, /continue-on-error: true/);
  assert.match(step, /event_type=release-published/);
});

test("metadata fast lane is wired through the PR gates with explicit aggregate gates", () => {
  for (const [file, profile] of [
    [".github/workflows/ci.yml", "ci"],
    [".github/workflows/macos-native.yml", "macos-native"],
    [".github/workflows/hub-performance.yml", "hub-performance"],
  ]) {
    const yaml = read(file);
    const scope = jobBlock(yaml, "scope");
    assert.match(scope, /scripts\/release-meta-scope\.mjs/);
    assert.match(scope, /--require-current/);
    const gate = jobBlock(yaml, "gate");
    assert.match(gate, new RegExp(`GATE_PROFILE: ${profile}`));
    assert.match(gate, /NEEDS_JSON: \$\{\{ toJSON\(needs\) \}\}/);
    assert.match(gate, /if: \$\{\{ always\(\) \}\}/);
  }
  const ci = read(".github/workflows/ci.yml");
  const verify = jobBlock(ci, "verify");
  assert.match(verify, /needs: scope/);
  assert.match(verify, /needs\.scope\.outputs\.mode == 'full'/);
  assert.match(ci, /pnpm test:release-scope/);
  const macos = read(".github/workflows/macos-native.yml");
  assert.match(jobBlock(macos, "native"), /needs: scope/);
  const hub = read(".github/workflows/hub-performance.yml");
  assert.match(jobBlock(hub, "baseline"), /needs: scope/);
});

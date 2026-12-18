import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { GATE_PROFILES, validateWorkflowGate } from "./verify-workflow-gate.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function needs(mode, overrides = {}) {
  const result = {
    scope: { result: "success", outputs: { mode } },
  };
  for (const job of GATE_PROFILES.ci) {
    result[job] = { result: mode === "full" ? "success" : "skipped" };
  }
  return { ...result, ...overrides };
}

test("full mode requires every heavy job to succeed", () => {
  const result = validateWorkflowGate("ci", needs("full"));
  assert.equal(result.ok, true);
  const failed = validateWorkflowGate("ci", needs("full", { android: { result: "failure" } }));
  assert.equal(failed.ok, false);
  assert.match(failed.errors.join("\n"), /android job result is failure, expected success/);
  const skipped = validateWorkflowGate("ci", needs("full", { verify: { result: "skipped" } }));
  assert.equal(skipped.ok, false);
});

test("meta mode requires heavy jobs to be skipped, not silently successful", () => {
  const result = validateWorkflowGate("ci", needs("meta"));
  assert.equal(result.ok, true);
  const unexpected = validateWorkflowGate("ci", needs("meta", { "windows-gui": { result: "success" } }));
  assert.equal(unexpected.ok, false);
  assert.match(unexpected.errors.join("\n"), /windows-gui job result is success, expected skipped/);
});

test("failed scope, missing jobs and unknown profiles fail closed", () => {
  const scraper = validateWorkflowGate("ci", needs("meta", { scope: { result: "failure", outputs: { mode: "meta" } } }));
  assert.equal(scraper.ok, false);
  const unknownMode = validateWorkflowGate("ci", needs("other"));
  assert.equal(unknownMode.ok, false);
  const unknownProfile = validateWorkflowGate("nope", needs("meta"));
  assert.equal(unknownProfile.ok, false);
  const missing = validateWorkflowGate("macos-native", { scope: { result: "success", outputs: { mode: "meta" } } });
  assert.equal(missing.ok, false);
});

test("macOS and Hub profiles only require their own heavy jobs", () => {
  assert.equal(validateWorkflowGate("macos-native", {
    scope: { result: "success", outputs: { mode: "meta" } },
    native: { result: "skipped" },
  }).ok, true);
  assert.equal(validateWorkflowGate("hub-performance", {
    scope: { result: "success", outputs: { mode: "full" } },
    baseline: { result: "success" },
  }).ok, true);
});

test("gate CLI is deterministic for repeated runs and exits non-zero on failure", () => {
  const passing = needs("full");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const run = spawnSync(process.execPath, ["scripts/verify-workflow-gate.mjs"], {
      cwd: repoRoot,
      env: { ...process.env, GATE_PROFILE: "ci", NEEDS_JSON: JSON.stringify(passing) },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
  }
  const failing = spawnSync(process.execPath, ["scripts/verify-workflow-gate.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      GATE_PROFILE: "ci",
      NEEDS_JSON: JSON.stringify(needs("full", { verify: { result: "failure" } })),
    },
    encoding: "utf8",
  });
  assert.notEqual(failing.status, 0);
  assert.match(failing.stderr, /verify job result is failure/);
});

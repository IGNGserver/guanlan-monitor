#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

export const GATE_PROFILES = Object.freeze({
  ci: Object.freeze(["verify", "go", "android", "windows-gui", "desktop", "web-visual", "electron-visual"]),
  "macos-native": Object.freeze(["native"]),
  "hub-performance": Object.freeze(["baseline"]),
});

/**
 * Verify that the scope job passed and every heavy job either ran to success
 * (full mode) or was skipped (release-metadata-only mode). A skipped heavy job
 * in full mode, or any failed/cancelled job, fails closed.
 */
export function validateWorkflowGate(profile, needs) {
  const heavyJobs = GATE_PROFILES[profile];
  if (!heavyJobs) {
    return { ok: false, errors: [`Unknown gate profile: ${String(profile)}`] };
  }
  if (!needs || typeof needs !== "object" || Array.isArray(needs)) {
    return { ok: false, errors: ["NEEDS_JSON must be a JSON object"] };
  }
  const errors = [];
  const scope = needs.scope;
  if (!scope || scope.result !== "success") {
    errors.push(`scope job result is ${scope?.result ?? "missing"}, expected success`);
  }
  const mode = scope?.outputs?.mode;
  if (mode !== "meta" && mode !== "full") {
    errors.push(`scope mode is ${String(mode)}, expected meta or full`);
  }
  for (const job of heavyJobs) {
    const result = needs[job]?.result;
    const expected = mode === "full" ? "success" : "skipped";
    if (result !== expected) {
      errors.push(`${job} job result is ${result ?? "missing"}, expected ${expected} in ${mode ?? "unknown"} mode`);
    }
  }
  return { ok: errors.length === 0, errors, mode: mode ?? null };
}

function main() {
  const profile = process.env.GATE_PROFILE;
  let needs;
  try {
    needs = JSON.parse(process.env.NEEDS_JSON ?? "");
  } catch (error) {
    console.error(`Invalid NEEDS_JSON: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  const result = validateWorkflowGate(profile, needs);
  if (!result.ok) {
    for (const error of result.errors) console.error(`[gate] ${error}`);
    process.exit(1);
  }
  console.log(`[gate] ${profile}: all planned ${result.mode} checks are accounted for.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

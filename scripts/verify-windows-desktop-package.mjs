#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WINDOWS_DESKTOP_REQUIRED_FILES = Object.freeze([
  "resources/app.asar",
  "resources/agent/device-state-console-agent.exe",
  "resources/agent/device-state-console-agent-backend.exe",
  "resources/agent/guanlan-agent.exe",
  "resources/agent/hardware-sensor-probe/HardwareSensorProbe.dll",
  "resources/agent/windows-hardware/librehardwaremonitor/LibreHardwareMonitorLib.dll",
  "resources/agent/windows-hardware/pawnio/PawnIO_setup.exe",
]);

/**
 * Verify the shared unpacked payload before compressing it once for the
 * Portable and Update asset names. Both ZIPs intentionally carry the same
 * application tree; compatibility is defined by this payload and its names.
 */
export function verifyWindowsDesktopPackage(root) {
  const resolvedRoot = path.resolve(root);
  const stat = fs.statSync(resolvedRoot, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) throw new Error(`Windows desktop unpacked directory not found: ${resolvedRoot}`);

  for (const relative of WINDOWS_DESKTOP_REQUIRED_FILES) {
    const file = path.join(resolvedRoot, relative);
    const fileStat = fs.statSync(file, { throwIfNoEntry: false });
    if (!fileStat?.isFile()) {
      throw new Error(`Windows desktop payload is missing required file: ${relative}`);
    }
  }

  const mainExecutables = fs.readdirSync(resolvedRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile()
      && /\.exe$/i.test(entry.name)
      && !/^uninstall /i.test(entry.name))
    .map((entry) => entry.name);
  if (mainExecutables.length !== 1) {
    throw new Error(`Expected exactly one top-level Windows executable, found ${mainExecutables.length}: ${mainExecutables.join(", ") || "(none)"}`);
  }
  return { root: resolvedRoot, executable: mainExecutables[0], files: WINDOWS_DESKTOP_REQUIRED_FILES.length };
}

function main() {
  const root = process.argv[2];
  if (!root) {
    console.error("Usage: node scripts/verify-windows-desktop-package.mjs <unpacked-directory>");
    process.exit(1);
  }
  try {
    const result = verifyWindowsDesktopPackage(root);
    console.log(`Windows Portable/Update payload verified: ${result.executable}; ${result.files} required files present.`);
  } catch (error) {
    console.error(`[verify-windows-desktop-package] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WINDOWS_DESKTOP_ARCHS = Object.freeze(["x64", "arm64"]);

// x64 payload keeps the bundled x64-only kernel sensor assets (PawnIO driver
// setup and the LibreHardwareMonitor library) that LHM needs.
export const WINDOWS_DESKTOP_REQUIRED_FILES = Object.freeze([
  "resources/app.asar",
  "resources/agent/device-state-console-agent.exe",
  "resources/agent/device-state-console-agent-backend.exe",
  "resources/agent/guanlan-agent.exe",
  "resources/agent/hardware-sensor-probe/HardwareSensorProbe.dll",
  "resources/agent/windows-hardware/librehardwaremonitor/LibreHardwareMonitorLib.dll",
  "resources/agent/windows-hardware/pawnio/PawnIO_setup.exe",
]);

// ARM64 builds ship the standard OS/hardware metrics payload only. The bundled
// kernel-sensor stack is x64-only for this product: PawnIO embeds an ARM64
// driver, but LibreHardwareMonitor ARM64 kernel sensors are non-functional
// upstream (PR #1945 unmerged, issue #1162), so windows-hardware/** is never
// staged or installed for ARM64. See docs/WINDOWS_ARM64.md.
export const WINDOWS_ARM64_DESKTOP_REQUIRED_FILES = Object.freeze([
  "resources/app.asar",
  "resources/agent/device-state-console-agent.exe",
  "resources/agent/device-state-console-agent-backend.exe",
  "resources/agent/guanlan-agent.exe",
  "resources/agent/hardware-sensor-probe/HardwareSensorProbe.dll",
]);

export const WINDOWS_DESKTOP_REQUIRED_FILES_BY_ARCH = Object.freeze({
  x64: WINDOWS_DESKTOP_REQUIRED_FILES,
  arm64: WINDOWS_ARM64_DESKTOP_REQUIRED_FILES,
});

export const WINDOWS_ARM64_FORBIDDEN_X64_DIRECTORY = "resources/agent/windows-hardware";

function normalizeArch(arch) {
  const value = String(arch ?? "x64").trim().toLowerCase();
  if (!WINDOWS_DESKTOP_ARCHS.includes(value)) {
    throw new Error(`Unsupported Windows desktop architecture: ${arch} (expected one of: ${WINDOWS_DESKTOP_ARCHS.join(", ")})`);
  }
  return value;
}

function collectFilesUnder(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesUnder(absolute));
    } else {
      files.push(absolute);
    }
  }
  return files;
}

function assertNoArm64X64Hardware(root) {
  const forbiddenPath = path.join(root, ...WINDOWS_ARM64_FORBIDDEN_X64_DIRECTORY.split("/"));
  const forbiddenStat = fs.lstatSync(forbiddenPath, { throwIfNoEntry: false });
  if (!forbiddenStat) return;

  if (forbiddenStat.isDirectory()) {
    const forbiddenFiles = collectFilesUnder(forbiddenPath);
    if (forbiddenFiles.length > 0) {
      const relativeFiles = forbiddenFiles.map((file) => path.relative(root, file).split(path.sep).join("/"));
      throw new Error(`Windows ARM64 payload must not contain x64-only hardware assets: ${relativeFiles.join(", ")}`);
    }
  }
  throw new Error(`Windows ARM64 payload must not contain the x64-only hardware directory: ${WINDOWS_ARM64_FORBIDDEN_X64_DIRECTORY}`);
}

/**
 * Verify the shared unpacked payload before compressing it once for the
 * Portable and Update asset names. Both ZIPs intentionally carry the same
 * application tree; compatibility is defined by this payload and its names.
 *
 * x64 requires the full x64-only kernel sensor payload. arm64 requires the
 * reduced payload and rejects any x64-only windows-hardware assets.
 */
export function verifyWindowsDesktopPackage(root, arch = "x64") {
  const normalizedArch = normalizeArch(arch);
  const resolvedRoot = path.resolve(root);
  const stat = fs.statSync(resolvedRoot, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) throw new Error(`Windows desktop unpacked directory not found: ${resolvedRoot}`);

  const requiredFiles = WINDOWS_DESKTOP_REQUIRED_FILES_BY_ARCH[normalizedArch];
  for (const relative of requiredFiles) {
    const file = path.join(resolvedRoot, relative);
    const fileStat = fs.statSync(file, { throwIfNoEntry: false });
    if (!fileStat?.isFile()) {
      throw new Error(`Windows desktop payload is missing required file: ${relative}`);
    }
  }

  if (normalizedArch === "arm64") {
    assertNoArm64X64Hardware(resolvedRoot);
  }

  const mainExecutables = fs.readdirSync(resolvedRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile()
      && /\.exe$/i.test(entry.name)
      && !/^uninstall /i.test(entry.name))
    .map((entry) => entry.name);
  if (mainExecutables.length !== 1) {
    throw new Error(`Expected exactly one top-level Windows executable, found ${mainExecutables.length}: ${mainExecutables.join(", ") || "(none)"}`);
  }
  return {
    root: resolvedRoot,
    executable: mainExecutables[0],
    arch: normalizedArch,
    files: requiredFiles.length,
  };
}

function main() {
  const [root, arch = "x64"] = process.argv.slice(2);
  if (!root) {
    console.error("Usage: node scripts/verify-windows-desktop-package.mjs <unpacked-directory> [x64|arm64]");
    process.exit(1);
  }
  try {
    const result = verifyWindowsDesktopPackage(root, arch);
    console.log(`Windows ${result.arch} Portable/Update payload verified: ${result.executable}; ${result.files} required files present.`);
  } catch (error) {
    console.error(`[verify-windows-desktop-package] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

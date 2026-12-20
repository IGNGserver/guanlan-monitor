import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  verifyWindowsDesktopPackage,
  WINDOWS_ARM64_DESKTOP_REQUIRED_FILES,
  WINDOWS_ARM64_FORBIDDEN_X64_DIRECTORY,
  WINDOWS_DESKTOP_ARCHS,
  WINDOWS_DESKTOP_REQUIRED_FILES,
  WINDOWS_DESKTOP_REQUIRED_FILES_BY_ARCH,
} from "./verify-windows-desktop-package.mjs";

function writeFixtureFiles(root, files) {
  for (const relative of files) {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "fixture");
  }
}

function createPayload(t, arch = "x64", files = WINDOWS_DESKTOP_REQUIRED_FILES_BY_ARCH[arch]) {
  const root = mkdtempSync(path.join(os.tmpdir(), "windows-desktop-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixtureFiles(root, files);
  return root;
}

test("accepts the complete x64 Portable/Update payload with one main executable", (t) => {
  const root = createPayload(t, "x64");
  writeFileSync(path.join(root, "观澜.exe"), "exe");
  writeFileSync(path.join(root, "Uninstall 观澜.exe"), "uninstaller");
  const result = verifyWindowsDesktopPackage(root);
  assert.equal(result.executable, "观澜.exe");
  assert.equal(result.arch, "x64");
  assert.equal(result.files, WINDOWS_DESKTOP_REQUIRED_FILES.length);
  assert.deepEqual(result.root, path.resolve(root));
});

test("accepts the complete arm64 payload without x64-only hardware assets", (t) => {
  const root = createPayload(t, "arm64");
  writeFileSync(path.join(root, "观澜.exe"), "exe");
  writeFileSync(path.join(root, "Uninstall 观澜.exe"), "uninstaller");
  // dotnet publish emits companion files beside the probe DLL; extra files are allowed.
  writeFileSync(path.join(root, "resources/agent/hardware-sensor-probe/HardwareSensorProbe.runtimeconfig.json"), "{}");
  const result = verifyWindowsDesktopPackage(root, "arm64");
  assert.equal(result.executable, "观澜.exe");
  assert.equal(result.arch, "arm64");
  assert.equal(result.files, WINDOWS_ARM64_DESKTOP_REQUIRED_FILES.length);
  assert.equal(WINDOWS_ARM64_DESKTOP_REQUIRED_FILES.length, 5);
});

test("rejects a missing required payload file", (t) => {
  const x64Root = createPayload(t, "x64");
  writeFileSync(path.join(x64Root, "观澜.exe"), "exe");
  rmSync(path.join(x64Root, "resources/app.asar"));
  assert.throws(() => verifyWindowsDesktopPackage(x64Root), /missing required file: resources\/app\.asar/);

  const arm64Root = createPayload(t, "arm64");
  writeFileSync(path.join(arm64Root, "观澜.exe"), "exe");
  rmSync(path.join(arm64Root, "resources/agent/hardware-sensor-probe/HardwareSensorProbe.dll"));
  assert.throws(
    () => verifyWindowsDesktopPackage(arm64Root, "arm64"),
    /missing required file: resources\/agent\/hardware-sensor-probe\/HardwareSensorProbe\.dll/
  );
});

test("rejects x64-only windows-hardware assets in an arm64 payload", (t) => {
  const root = createPayload(t, "arm64");
  writeFileSync(path.join(root, "观澜.exe"), "exe");
  writeFixtureFiles(root, [
    `${WINDOWS_ARM64_FORBIDDEN_X64_DIRECTORY}/pawnio/PawnIO_setup.exe`,
    `${WINDOWS_ARM64_FORBIDDEN_X64_DIRECTORY}/librehardwaremonitor/LibreHardwareMonitorLib.dll`,
  ]);
  assert.throws(
    () => verifyWindowsDesktopPackage(root, "arm64"),
    /Windows ARM64 payload must not contain x64-only hardware assets: (?=.*windows-hardware\/pawnio\/PawnIO_setup\.exe)(?=.*windows-hardware\/librehardwaremonitor\/LibreHardwareMonitorLib\.dll)/
  );

  const emptyRoot = createPayload(t, "arm64");
  writeFileSync(path.join(emptyRoot, "观澜.exe"), "exe");
  mkdirSync(path.join(emptyRoot, ...WINDOWS_ARM64_FORBIDDEN_X64_DIRECTORY.split("/")), { recursive: true });
  assert.throws(
    () => verifyWindowsDesktopPackage(emptyRoot, "arm64"),
    /must not contain the x64-only hardware directory: resources\/agent\/windows-hardware/
  );

  // The same windows-hardware tree stays valid for x64.
  const x64Root = createPayload(t, "x64");
  writeFileSync(path.join(x64Root, "观澜.exe"), "exe");
  const x64Result = verifyWindowsDesktopPackage(x64Root, "x64");
  assert.equal(x64Result.arch, "x64");
  assert.equal(x64Result.files, WINDOWS_DESKTOP_REQUIRED_FILES.length);
});

test("rejects missing or ambiguous top-level executables", (t) => {
  const empty = createPayload(t, "x64");
  assert.throws(() => verifyWindowsDesktopPackage(empty), /Expected exactly one top-level Windows executable, found 0/);

  const duplicate = createPayload(t, "x64");
  writeFileSync(path.join(duplicate, "观澜.exe"), "exe");
  writeFileSync(path.join(duplicate, "Other.exe"), "exe");
  assert.throws(() => verifyWindowsDesktopPackage(duplicate), /found 2/);

  const arm64Duplicate = createPayload(t, "arm64");
  writeFileSync(path.join(arm64Duplicate, "观澜.exe"), "exe");
  writeFileSync(path.join(arm64Duplicate, "Other.exe"), "exe");
  assert.throws(() => verifyWindowsDesktopPackage(arm64Duplicate, "arm64"), /found 2/);
});

test("rejects unsupported architecture names", (t) => {
  const root = createPayload(t, "x64");
  writeFileSync(path.join(root, "观澜.exe"), "exe");
  assert.deepEqual(WINDOWS_DESKTOP_ARCHS, ["x64", "arm64"]);
  assert.throws(() => verifyWindowsDesktopPackage(root, "ia32"), /Unsupported Windows desktop architecture: ia32/);
  assert.throws(() => verifyWindowsDesktopPackage(root, ""), /Unsupported Windows desktop architecture/);
});

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyWindowsDesktopPackage, WINDOWS_DESKTOP_REQUIRED_FILES } from "./verify-windows-desktop-package.mjs";

function createBundle(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "windows-desktop-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const relative of WINDOWS_DESKTOP_REQUIRED_FILES) {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "fixture");
  }
  return root;
}

test("accepts the complete Portable/Update payload with one main executable", (t) => {
  const root = createBundle(t);
  writeFileSync(path.join(root, "观澜.exe"), "exe");
  writeFileSync(path.join(root, "Uninstall 观澜.exe"), "uninstaller");
  const result = verifyWindowsDesktopPackage(root);
  assert.equal(result.executable, "观澜.exe");
  assert.equal(result.files, WINDOWS_DESKTOP_REQUIRED_FILES.length);
});

test("rejects a missing required payload file", (t) => {
  const root = createBundle(t);
  writeFileSync(path.join(root, "观澜.exe"), "exe");
  rmSync(path.join(root, "resources/app.asar"));
  assert.throws(() => verifyWindowsDesktopPackage(root), /missing required file: resources\/app\.asar/);
});

test("rejects missing or ambiguous top-level executables", (t) => {
  const empty = createBundle(t);
  assert.throws(() => verifyWindowsDesktopPackage(empty), /Expected exactly one top-level Windows executable, found 0/);

  const duplicate = createBundle(t);
  writeFileSync(path.join(duplicate, "观澜.exe"), "exe");
  writeFileSync(path.join(duplicate, "Other.exe"), "exe");
  assert.throws(() => verifyWindowsDesktopPackage(duplicate), /found 2/);
});

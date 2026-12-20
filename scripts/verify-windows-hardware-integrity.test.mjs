import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  DEFAULT_PAWNIO_BINARY,
  PAWNIO_PIN,
  PAWNIO_SHA256_SIDECAR_PATH,
  PAWNIO_SOURCE_METADATA_PATH,
  findForbiddenArm64HardwareAssets,
  parseCliArgs,
  parsePawnIoInf,
  verifyArm64Bundle,
  verifyEmbeddedArm64PawnIo,
  verifyPawnIoInstaller,
  verifyPawnIoSourceMetadata,
  verifyPawnIoSidecar,
} from "./verify-windows-hardware-integrity.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const scriptPath = fileURLToPath(new URL("./verify-windows-hardware-integrity.mjs", import.meta.url));
const metadata = JSON.parse(readFileSync(PAWNIO_SOURCE_METADATA_PATH, "utf8"));
const installer = readFileSync(DEFAULT_PAWNIO_BINARY);

function runCli(args) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

function createTempDir(t, prefix = "windows-hardware-integrity-") {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeFixture(root, relative, content = "fixture") {
  const file = path.join(root, ...relative.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function createArm64Payload(t, files = [
  "resources/app.asar",
  "resources/agent/device-state-console-agent.exe",
  "resources/agent/device-state-console-agent-backend.exe",
  "resources/agent/guanlan-agent.exe",
  "resources/agent/hardware-sensor-probe/HardwareSensorProbe.dll",
  "观澜.exe",
]) {
  const root = createTempDir(t, "windows-arm64-payload-");
  for (const relative of files) writeFixture(root, relative);
  return root;
}

test("x64 default mode verifies pinned installer, sidecar, metadata and embedded ARM64 evidence", () => {
  const run = runCli([]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^PawnIO integrity verified: 1f519a22e47187f70a1379a48ca604981c4fcf694f4e65b734aaa74a9fba3032$/m);
  assert.match(run.stdout, /PawnIO embedded ARM64 driver verified: 8113d5850e4d7d2cbf7573b12a1de57f254f51b925b017e105fb558ce3a16600/);
  assert.match(run.stdout, /0xaa64, ntarm64, Microsoft Windows Hardware Compatibility Publisher/);
  assert.equal(run.stderr, "");
});

test("x64 explicit --arch x64 and legacy positional forms accept the pinned binary", () => {
  for (const args of [
    [DEFAULT_PAWNIO_BINARY],
    ["--arch", "x64", DEFAULT_PAWNIO_BINARY],
    ["--arch=x64", DEFAULT_PAWNIO_BINARY],
    ["--arch", "x64"],
  ]) {
    const run = runCli(args);
    assert.equal(run.status, 0, `${args.join(" ")}: ${run.stderr}`);
    assert.match(run.stdout, /PawnIO integrity verified: 1f519a22/);
  }
});

test("x64 rejects a tampered installer and never reports it as verified", (t) => {
  const directory = createTempDir(t);
  const tampered = writeFixture(directory, "PawnIO_setup.exe", "not the pinned installer");
  for (const args of [
    ["--arch", "x64", tampered],
    [tampered],
    ["--arch=x64", tampered],
  ]) {
    const run = runCli(args);
    assert.equal(run.status, 1, `${args.join(" ")} unexpectedly passed`);
    assert.match(run.stderr, /PawnIO SHA-256 mismatch/);
    assert.doesNotMatch(run.stdout, /PawnIO integrity verified/);
  }
});

test("x64 metadata pin rejects tampered source and embedded ARM64 metadata", () => {
  assert.equal(verifyPawnIoSourceMetadata(metadata), true);
  for (const [label, mutate, pattern] of [
    ["source", (value) => { value.source = "https://example.invalid/PawnIO_setup.exe"; }, /not pinned to the expected official release/],
    ["sha256", (value) => { value.sha256 = "0".repeat(64); }, /not pinned to the expected official release/],
    ["architectures", (value) => { value.architectures = ["x64"]; }, /must pin the x64 asset and embedded ARM64 driver architectures/],
    ["cabinet sha256", (value) => { value.embedded.cabinet.sha256 = "0".repeat(64); }, /embedded cabinet metadata is not pinned \(sha256\)/],
    ["arm64 driver sha256", (value) => { value.embedded.arm64.driverSha256 = "0".repeat(64); }, /embedded ARM64 metadata is not pinned \(driverSha256\)/],
    ["arm64 catalog signer", (value) => { value.embedded.arm64.catalogSigner = "Example Signer"; }, /embedded ARM64 metadata is not pinned \(catalogSigner\)/],
    ["arm64 pe machine", (value) => { value.embedded.arm64.driverPeMachine = "0x8664"; }, /embedded ARM64 metadata is not pinned \(driverPeMachine\)/],
    ["arm64 missing", (value) => { delete value.embedded.arm64; }, /missing the embedded ARM64 driver pin/],
  ]) {
    const tampered = structuredClone(metadata);
    mutate(tampered);
    assert.throws(() => verifyPawnIoSourceMetadata(tampered), pattern, label);
  }
});

test("x64 sidecar pin rejects malformed or mismatched sidecars", () => {
  assert.equal(
    verifyPawnIoSidecar(readFileSync(PAWNIO_SHA256_SIDECAR_PATH, "utf8")),
    PAWNIO_PIN.sha256,
  );
  assert.throws(() => verifyPawnIoSidecar("not-a-sha256  PawnIO_setup.exe\n"), /sidecar is missing or malformed/);
  assert.throws(
    () => verifyPawnIoSidecar(`${"0".repeat(64)}  agents/windows-hardware/pawnio/PawnIO_setup.exe\n`),
    /sidecar is not pinned to the expected source hash/,
  );
});

test("ARM64 embedded driver pin is extracted from the pinned installer and matches metadata", () => {
  assert.deepEqual(metadata.architectures, ["x64", "arm64"]);
  const embedded = verifyEmbeddedArm64PawnIo(installer, metadata);
  assert.equal(embedded.resourcePath, "RCDATA/105/1033");
  assert.equal(embedded.cabinetSha256, PAWNIO_PIN.embedded.cabinet.sha256);
  assert.equal(embedded.folderCount, 13);
  assert.equal(embedded.fileCount, 25);
  assert.equal(embedded.arm64.cabinetFolder, 3);
  assert.equal(embedded.arm64.driverFile, "PawnIO.sys");
  assert.equal(embedded.arm64.driverSha256, "8113d5850e4d7d2cbf7573b12a1de57f254f51b925b017e105fb558ce3a16600");
  assert.equal(embedded.arm64.driverPeMachine, "0xaa64");
  assert.equal(embedded.arm64.driverVersion, "2.2.0.0");
  assert.equal(embedded.arm64.driverDate, "03/11/2026");
  assert.equal(embedded.arm64.infArch, "ntarm64");
  assert.equal(embedded.arm64.infSha256, "9989a2d6985f1131dc7618cb0a4e76f5e59c4837c5057ed765b80bc979ac00cb");
  assert.equal(embedded.arm64.catalogSha256, "d95848578d62d33d9eed30b7478d323611818ff6a38c43363aca58777e2f8d35");
  assert.equal(embedded.arm64.catalogSigner, "Microsoft Windows Hardware Compatibility Publisher");
  assert.equal(embedded.arm64.catalogBindsDriver, true);
  assert.equal(embedded.arm64.catalogBindsInf, true);
  // Every pinned metadata field must agree with what was extracted from the installer.
  for (const [key, value] of Object.entries(metadata.embedded.arm64)) {
    if (key === "variant") continue;
    assert.equal(embedded.arm64[key], value, `metadata/extracted mismatch for ${key}`);
  }
  assert.equal(metadata.embedded.arm64.variant, embedded.arm64.variant);
  const result = verifyPawnIoInstaller(installer);
  assert.equal(result.digest, PAWNIO_PIN.sha256);
  assert.equal(result.embedded.arm64.driverSha256, PAWNIO_PIN.embedded.arm64.driverSha256);
});

test("INF parsing keeps the ARM64 architecture, version and catalog bindings", () => {
  const parsed = parsePawnIoInf([
    "[Version]",
    'Provider\t= "namazso"',
    "CatalogFile\t= PawnIO.cat",
    "DriverVer   = 03/11/2026,2.2.0.0",
    "[Manufacturer]",
    '"namazso" = Standard,ntarm64.10.0...17763',
    "[DestinationDirs]",
    "DefaultDestDir = 13",
    "ServiceBinary  = %13%\\PawnIO.sys",
  ].join("\n"));
  assert.equal(parsed.arch, "ntarm64");
  assert.equal(parsed.driverDate, "03/11/2026");
  assert.equal(parsed.driverVersion, "2.2.0.0");
  assert.equal(parsed.catalogFile, "PawnIO.cat");
  assert.equal(parsed.provider, "namazso");
  assert.equal(parsed.defaultDestDir, "13");
  assert.equal(parsed.serviceBinary, "%13%\\PawnIO.sys");
});

test("ARM64 clean payload without x64-only hardware assets passes for both flag forms", (t) => {
  const root = createArm64Payload(t);
  // Unrelated files outside a windows-hardware tree must not trip the exclusion.
  writeFixture(root, "tools/PawnIO_setup.exe");
  writeFixture(root, "docs/librehardwaremonitor-notes.txt");
  for (const args of [
    ["--arch", "arm64", root],
    ["--arch=arm64", root],
  ]) {
    const run = runCli(args);
    assert.equal(run.status, 0, `${args.join(" ")}: ${run.stderr}`);
    assert.match(run.stdout, /Windows ARM64 hardware assets verified: no x64-only kernel sensor assets under /);
    assert.doesNotMatch(run.stdout, /PawnIO integrity verified/);
  }
  assert.deepEqual(findForbiddenArm64HardwareAssets(root), []);
  assert.deepEqual(verifyArm64Bundle(root), { root: path.resolve(root), forbidden: [] });
});

test("ARM64 rejects PawnIO_setup.exe anywhere under a windows-hardware tree", (t) => {
  for (const relative of [
    "release/desktop-agent/windows-hardware/pawnio/PawnIO_setup.exe",
    "resources/agent/windows-hardware/pawnio/PawnIO_setup.exe",
  ]) {
    const root = createArm64Payload(t);
    writeFixture(root, relative);
    const run = runCli(["--arch", "arm64", root]);
    assert.equal(run.status, 1, relative);
    assert.match(run.stderr, /Windows ARM64 payload must not contain x64-only kernel sensor assets:/);
    assert.ok(run.stderr.includes(relative), `${run.stderr} should name ${relative}`);
  }
});

test("ARM64 rejects LibreHardwareMonitorLib.dll anywhere under a windows-hardware tree", (t) => {
  for (const relative of [
    "release/desktop-agent/windows-hardware/librehardwaremonitor/LibreHardwareMonitorLib.dll",
    "resources/agent/windows-hardware/librehardwaremonitor/LibreHardwareMonitorLib.dll",
  ]) {
    const root = createArm64Payload(t);
    writeFixture(root, relative);
    const run = runCli(["--arch", "arm64", root]);
    assert.equal(run.status, 1, relative);
    assert.match(run.stderr, /Windows ARM64 payload must not contain x64-only kernel sensor assets:/);
    assert.ok(run.stderr.includes(relative), `${run.stderr} should name ${relative}`);
  }
});

test("ARM64 rejects the whole windows-hardware tree and reports every offending path", (t) => {
  const root = createArm64Payload(t);
  writeFixture(root, "release/desktop-agent/windows-hardware/pawnio/PawnIO_setup.exe");
  writeFixture(root, "release/desktop-agent/windows-hardware/pawnio/PawnIO_setup.exe.sha256");
  writeFixture(root, "release/desktop-agent/windows-hardware/librehardwaremonitor/LibreHardwareMonitorLib.dll");
  writeFixture(root, "release/desktop-agent/windows-hardware/librehardwaremonitor/HidSharp.dll");
  const run = runCli(["--arch", "arm64", root]);
  assert.equal(run.status, 1);
  for (const relative of [
    "release/desktop-agent/windows-hardware/pawnio/PawnIO_setup.exe",
    "release/desktop-agent/windows-hardware/pawnio/PawnIO_setup.exe.sha256",
    "release/desktop-agent/windows-hardware/librehardwaremonitor/LibreHardwareMonitorLib.dll",
    "release/desktop-agent/windows-hardware/librehardwaremonitor/HidSharp.dll",
  ]) {
    assert.ok(run.stderr.includes(relative), `${run.stderr} should name ${relative}`);
  }
});

test("ARM64 rejects empty windows-hardware directories and case variants", (t) => {
  const emptyDirRoot = createArm64Payload(t);
  mkdirSync(path.join(emptyDirRoot, "resources/agent/windows-hardware"), { recursive: true });
  const emptyDirRun = runCli(["--arch", "arm64", emptyDirRoot]);
  assert.equal(emptyDirRun.status, 1);
  assert.match(emptyDirRun.stderr, /resources\/agent\/windows-hardware\//);

  const caseRoot = createArm64Payload(t);
  writeFixture(caseRoot, "release/desktop-agent/WINDOWS-HARDWARE/PAWNIO/pawnio_setup.exe");
  const caseRun = runCli(["--arch", "arm64", caseRoot]);
  assert.equal(caseRun.status, 1);
  assert.match(caseRun.stderr, /WINDOWS-HARDWARE\/PAWNIO\/pawnio_setup\.exe/);
});

test("ARM64 rejects invalid, missing, file, or empty bundle roots", (t) => {
  const directory = createTempDir(t);
  const file = writeFixture(directory, "payload.zip", "not a directory");
  const empty = createTempDir(t, "windows-arm64-empty-");
  const directoriesOnly = createTempDir(t, "windows-arm64-dirs-only-");
  mkdirSync(path.join(directoriesOnly, "resources/agent"), { recursive: true });
  const cases = [
    [["--arch", "arm64"], /--arch arm64 requires a bundle root directory/],
    [["--arch", "arm64", path.join(directory, "missing")], /Windows ARM64 bundle root not found/],
    [["--arch", "arm64", file], /Windows ARM64 bundle root is not a directory/],
    [["--arch", "arm64", empty], /Windows ARM64 bundle root is empty/],
    [["--arch", "arm64", directoriesOnly], /Windows ARM64 bundle root is empty/],
  ];
  for (const [args, pattern] of cases) {
    const run = runCli(args);
    assert.equal(run.status, 1, args.join(" "));
    assert.match(run.stderr, pattern);
  }
});

test("CLI and parser reject unsupported architectures, options and extra arguments", (t) => {
  const root = createArm64Payload(t);
  const cases = [
    [["--arch", "ia32", root], /Unsupported architecture: ia32/],
    [["--arch=ia32", root], /Unsupported architecture: ia32/],
    [["--arch"], /Missing value for --arch/],
    [["--arch", "--arch=arm64", root], /Missing value for --arch/],
    [["--bogus", root], /Unknown option: --bogus/],
    [["--arch", "x64", "--arch", "arm64", root], /Duplicate --arch option/],
    [["--arch", "x64", "one", "two"], /Unexpected extra argument: two/],
    [["--arch", "arm64", root, "extra"], /Unexpected extra argument: extra/],
    [[""], /Target path must not be empty/],
  ];
  for (const [args, pattern] of cases) {
    const run = runCli(args);
    assert.equal(run.status, 1, args.join(" "));
    assert.match(run.stderr, pattern);
  }
  assert.throws(() => parseCliArgs(["--arch", "arm64"]), /requires a bundle root directory/);
  assert.deepEqual(parseCliArgs([]), { arch: "x64", target: undefined });
  assert.deepEqual(parseCliArgs(["--arch=arm64", root]), { arch: "arm64", target: root });
  assert.deepEqual(parseCliArgs(["--arch", "X64", DEFAULT_PAWNIO_BINARY]), { arch: "x64", target: DEFAULT_PAWNIO_BINARY });
  assert.deepEqual(parseCliArgs(["--", "-odd-name"]), { arch: "x64", target: "-odd-name" });
});

test("x64 missing binary path fails with a clear read error", (t) => {
  const directory = createTempDir(t);
  const missing = path.join(directory, "missing-PawnIO_setup.exe");
  const run = runCli(["--arch", "x64", missing]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Failed to read PawnIO installer/);
});

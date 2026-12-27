import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { GATE_PROFILES } from "./verify-workflow-gate.mjs";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

function jobBlock(yaml, name) {
  const marker = `\n  ${name}:\n`;
  const start = yaml.indexOf(marker);
  assert.notEqual(start, -1, `missing job ${name}`);
  const rest = yaml.slice(start + marker.length);
  const next = /\n  [A-Za-z0-9_-]+:\n/.exec(`\n${rest}`);
  return next ? rest.slice(0, next.index - 1) : rest;
}

function stepBlock(yaml, name) {
  const marker = `      - name: ${name}\n`;
  const start = yaml.indexOf(marker);
  assert.notEqual(start, -1, `missing step ${name}`);
  const rest = yaml.slice(start + marker.length);
  const next = /\n {6}- [A-Za-z0-9_-]+:/.exec(`\n${rest}`);
  return next ? rest.slice(0, next.index - 1) : rest;
}

function matrixEntry(yaml, firstLine) {
  const marker = `          - ${firstLine}\n`;
  const start = yaml.indexOf(marker);
  assert.notEqual(start, -1, `missing matrix entry ${firstLine}`);
  const rest = yaml.slice(start + marker.length);
  const next = /\n          - [A-Za-z0-9_]+: /.exec(`\n${rest}`);
  return next ? rest.slice(0, next.index - 1) : rest;
}

function assertWindowsSetupPath(block) {
  assert.match(block, /guanlan-windows-setup-\$\{\{ matrix\.arch \}\}-v\$\{version\}\.exe/);
}

test("release-test keeps full verification before building and atomic publish after all platforms", () => {
  const yaml = read(".github/workflows/release-test.yml");
  assert.match(yaml, /^  verify:\n/m);
  assert.equal(yaml.includes("release-meta-scope.mjs"), false);
  assert.ok(yaml.indexOf("  verify:\n") < yaml.indexOf("  windows:\n"), "verify must run before Windows builds");
  const verify = jobBlock(yaml, "verify");
  assert.match(verify, /go test \.\/\.\.\./);
  assert.match(verify, /GOOS=windows GOARCH=amd64 go build \.\/\.\.\./);
  assert.match(verify, /GOOS=windows GOARCH=arm64 go build \.\/\.\.\./);
  const publish = jobBlock(yaml, "publish");
  assert.match(publish, /if: \$\{\{ always\(\)/);
  for (const job of ["windows", "windows-gui", "headless-windows", "linux-gui", "headless-linux", "android", "ios"]) {
    assert.match(publish, new RegExp(`^\\s*- ${job}$`, "m"), `publish must wait for ${job}`);
    assert.match(
      publish,
      new RegExp(`needs(?:\\.${job}|\\['${job}'\\])\\.result == 'success'`),
      `publish must require ${job} to succeed`,
    );
  }
  assert.match(publish, /pattern: "\*-release-assets"/);
  assert.match(publish, /merge-multiple: true/);
  assert.match(publish, /files: release-assets\/\*\*\/\*/);
});

test("release-test builds Windows x64 and ARM64 setup installers without redundant Portable/Update zips", () => {
  const yaml = read(".github/workflows/release-test.yml");
  const windows = jobBlock(yaml, "windows");
  assert.match(windows, /runs-on: \$\{\{ matrix\.runner \}\}/);
  assert.equal(windows.includes("runs-on: windows-latest"), false);

  const x64 = matrixEntry(windows, "arch: x64");
  assert.match(x64, /runner: windows-latest/);
  assert.match(x64, /goarch: amd64/);
  assert.match(x64, /rid: win-x64/);
  assert.match(x64, /unpacked: win-unpacked/);
  assert.match(x64, /build_artifact: windows-release-assets/);

  const arm64 = matrixEntry(windows, "arch: arm64");
  assert.match(arm64, /runner: windows-11-arm/);
  assert.match(arm64, /goarch: arm64/);
  assert.match(arm64, /rid: win-arm64/);
  assert.match(arm64, /unpacked: win-arm64-unpacked/);
  assert.match(arm64, /build_artifact: windows-arm64-release-assets/);

  const agentBuild = stepBlock(windows, "Build bundled Windows Agent binaries");
  assert.match(agentBuild, /\$env:GOOS = "windows"/);
  assert.match(agentBuild, /\$env:GOARCH = "\$\{\{ matrix\.goarch \}\}"/);
  assert.match(agentBuild, /device-state-console-agent-backend\.exe/);
  assert.match(agentBuild, /guanlan-agent\.exe/);

  const x64Assets = stepBlock(windows, "Add Windows hardware sensor probe and monitor assets (x64)");
  assert.match(x64Assets, /if: matrix\.arch == 'x64'/);
  assert.match(x64Assets, /-r \$\{\{ matrix\.rid \}\}/);
  assert.match(x64Assets, /Copy-Item -Path "agents\/windows-hardware" -Destination "release\/desktop-agent\/windows-hardware" -Recurse -Force/);
  assert.match(x64Assets, /node scripts\/verify-windows-hardware-integrity\.mjs\n/);
  assert.match(x64Assets, /Get-AuthenticodeSignature/);
  assert.equal(x64Assets.includes("--arch arm64"), false);

  const arm64Assets = stepBlock(windows, "Add Windows ARM64 hardware sensor probe without x64 hardware assets");
  assert.match(arm64Assets, /if: matrix\.arch == 'arm64'/);
  assert.match(arm64Assets, /-r \$\{\{ matrix\.rid \}\}/);
  assert.equal(arm64Assets.includes('Copy-Item -Path "agents/windows-hardware"'), false);
  assert.match(arm64Assets, /Test-Path -LiteralPath "release\/desktop-agent\/windows-hardware"/);
  assert.match(arm64Assets, /node scripts\/verify-windows-hardware-integrity\.mjs --arch arm64 release\/desktop-agent/);

  const packageStep = stepBlock(windows, "Build Windows Electron setup and portable assets");
  assert.match(packageStep, /electron-builder --win nsis dir --publish never "--config\.directories\.output=\$outputDir" --\$\{\{ matrix\.arch \}\}/);
  assert.match(packageStep, /\$unpacked = Join-Path \$outputDir "\$\{\{ matrix\.unpacked \}\}"/);
  assertWindowsSetupPath(packageStep);
  assert.match(packageStep, /node scripts\/verify-electron-artifact-version\.mjs \$unpacked \$version/);
  assert.match(packageStep, /if \("\$\{\{ matrix\.arch \}\}" -eq "x64"\)/);
  assert.match(packageStep, /node scripts\/verify-windows-hardware-integrity\.mjs --arch arm64 \$unpacked/);
  assert.match(packageStep, /node scripts\/verify-windows-desktop-package\.mjs \$unpacked \$\{\{ matrix\.arch \}\}/);
  assert.equal(windows.includes("Compress-Archive"), false);
  assert.equal(windows.includes("Windows-Portable"), false);
  assert.equal(windows.includes("Windows-Update"), false);

  const smoke = stepBlock(windows, "Smoke test bundled Windows Agent backend");
  assert.equal(smoke.includes("if:"), false, "backend smoke test must run for both architectures");
  assert.match(smoke, /release\/desktop-agent\/device-state-console-agent-backend\.exe/);

  // x64-only PawnIO/LHM handling must appear only on the x64 path; ARM64 must
  // never stage or require the x64-only windows-hardware payload.
  assert.equal((windows.match(/Copy-Item -Path "agents\/windows-hardware"/g) ?? []).length, 1);
  assert.equal((windows.match(/Get-AuthenticodeSignature/g) ?? []).length, 2);
  assert.equal((windows.match(/--arch arm64/g) ?? []).length, 2);

  const upload = stepBlock(windows, "Upload Windows assets");
  assert.match(upload, /name: \$\{\{ matrix\.build_artifact \}\}/);
  assert.match(upload, /guanlan-windows-setup-\$\{\{ matrix\.arch \}\}-v\*\.exe/);
  assert.equal(upload.includes("Windows-Update"), false);
  assert.equal(upload.includes("Windows-Portable"), false);
});

test("Windows GUI acceptance and headless verification run for x64 and ARM64 after the build matrix", () => {
  const yaml = read(".github/workflows/release-test.yml");
  const gui = jobBlock(yaml, "windows-gui");
  const headless = jobBlock(yaml, "headless-windows");
  assert.match(gui, /needs: windows/);
  assert.match(gui, /runs-on: \$\{\{ matrix\.runner \}\}/);
  assert.equal(gui.includes("runs-on: windows-latest"), false);
  assert.match(gui, /Silently install, reinstall and verify Windows GUI setup/);
  assert.match(gui, /\$reinstaller = Start-Process/);
  assertWindowsSetupPath(stepBlock(gui, "Silently install, reinstall and verify Windows GUI setup"));
  assert.match(gui, /Launch installed Release setup and capture Windows evidence/);
  assert.match(gui, /DSC_RELEASE_ARCH: \$\{\{ matrix\.arch \}\}/);
  assert.match(gui, /node scripts\/electron-release-acceptance\.cjs \$main\[0\]\.FullName \$evidenceDir/);
  assert.match(gui, /Windows-Release-Launch-Evidence-v\$\{version\}\$\{\{ matrix\.evidence_suffix \}\}\.json/);
  assert.equal(gui.includes("Compress-Archive"), false);

  const guiX64 = matrixEntry(gui, "arch: x64");
  assert.match(guiX64, /runner: windows-latest/);
  assert.match(guiX64, /build_artifact: windows-release-assets/);
  assert.match(guiX64, /evidence_artifact: windows-gui-launch-evidence-x64/);
  assert.match(guiX64, /evidence_suffix: ""/);
  assert.match(guiX64, /evidence_path: release\/windows-desktop\/release-launch-evidence\/Windows-Release-Launch-Evidence-v\*\.json/);

  const guiArm64 = matrixEntry(gui, "arch: arm64");
  assert.match(guiArm64, /runner: windows-11-arm/);
  assert.match(guiArm64, /build_artifact: windows-arm64-release-assets/);
  assert.match(guiArm64, /evidence_artifact: windows-gui-launch-evidence-arm64/);
  assert.match(guiArm64, /evidence_suffix: "-arm64"/);
  assert.match(guiArm64, /evidence_path: release\/windows-desktop\/release-launch-evidence\/Windows-Release-Launch-Evidence-v\*-arm64\.json/);

  assert.match(stepBlock(gui, "Download the Windows install package"), /name: \$\{\{ matrix\.build_artifact \}\}/);
  const guiUpload = stepBlock(gui, "Upload Windows GUI launch evidence");
  assert.match(guiUpload, /name: \$\{\{ matrix\.evidence_artifact \}\}/);
  assert.match(guiUpload, /path: \$\{\{ matrix\.evidence_path \}\}/);

  assert.match(headless, /needs: windows/);
  assert.equal(headless.includes("needs: windows-gui"), false);
  assert.match(headless, /runs-on: \$\{\{ matrix\.runner \}\}/);
  assert.equal(headless.includes("runs-on: windows-latest"), false);
  assert.match(headless, /Install silently with configuration switches/);
  assertWindowsSetupPath(stepBlock(headless, "Install silently with configuration switches"));
  assert.match(headless, /Verify the machine-scope service and the first upload/);
  assert.match(headless, /Verify silent uninstall removes the service and keeps the configuration/);
  assert.match(stepBlock(headless, "Download the Windows install package"), /name: \$\{\{ matrix\.build_artifact \}\}/);

  const headlessX64 = matrixEntry(headless, "arch: x64");
  assert.match(headlessX64, /runner: windows-latest/);
  assert.match(headlessX64, /build_artifact: windows-release-assets/);
  const headlessArm64 = matrixEntry(headless, "arch: arm64");
  assert.match(headlessArm64, /runner: windows-11-arm/);
  assert.match(headlessArm64, /build_artifact: windows-arm64-release-assets/);
});

test("release publish validation enforces clean installable asset set with iOS IPAs and no sidecars", () => {
  const yaml = read(".github/workflows/release-test.yml");
  const ios = jobBlock(yaml, "ios");
  assert.match(ios, /fromJSON\(needs\.macos_runner\.outputs\.runner/);
  assert.match(ios, /macos-26/);
  assert.match(ios, /bash ios\/scripts\/select-xcode\.sh/);
  assert.match(ios, /bash ios\/scripts\/archive\.sh/);
  assert.match(ios, /name: ios-release-assets/);
  assert.match(ios, /path: dist-ios\/guanlan-ios-v\*\.ipa/);

  const publish = jobBlock(yaml, "publish");
  const validate = stepBlock(publish, "Validate tag and asset set");
  assert.equal(validate.includes("sha256sum"), false);
  for (const [asset, count] of [
    ["*.sha256", 0],
    ["*.json", 0],
    ["*.zip", 0],
    ["guanlan-windows-setup-*-v*.exe", 2],
    ["guanlan-windows-setup-x64-v*.exe", 1],
    ["guanlan-windows-setup-arm64-v*.exe", 1],
    ["guanlan-linux-v*.deb", 1],
    ["guanlan-android-v*.apk", 1],
    ["*-app-only*", 0],
    ["guanlan-ios-v*.ipa", 1],
  ]) {
    assert.ok(
      validate.includes(`-name '${asset}' | wc -l)" -eq ${count}`),
      `publish must require ${count} ${asset}`,
    );
  }
  assert.ok(validate.includes('-name "guanlan-ios-v${version}.ipa" | wc -l)" -eq 1'));
  assert.equal(validate.includes("app-only.ipa"), false);
  assert.ok(validate.includes('test "$(find release-assets -type f | wc -l)" -eq 5'));
  assert.match(yaml, /contains\(github\.ref_name, '-'\) && 'test' \|\| 'stable'/);
});

test("website dispatch cannot fail a published release workflow and block update-feed", () => {
  const yaml = read(".github/workflows/release-test.yml");
  const start = yaml.indexOf("- name: Trigger website deploy");
  assert.notEqual(start, -1, "missing website dispatch step");
  const step = yaml.slice(start);
  assert.match(step, /continue-on-error: true/);
  assert.match(step, /event_type=release-published/);
  assert.match(step, /if: inputs\.deploy_website == true/);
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
  assert.match(verify, /node --test scripts\/verify-windows-hardware-integrity\.test\.mjs/);
  assert.match(verify, /pnpm test:device-updates/);
  const macos = read(".github/workflows/macos-native.yml");
  assert.match(jobBlock(macos, "native"), /needs: \[scope, macos_runner\]/);
  const hub = read(".github/workflows/hub-performance.yml");
  assert.match(jobBlock(hub, "baseline"), /needs: scope/);
});

test("ci cross-compiles Windows Go agents and packages both Windows desktop architectures", () => {
  const ci = read(".github/workflows/ci.yml");
  const go = jobBlock(ci, "go");
  assert.match(go, /working-directory: agents/);
  assert.match(go, /go build \.\/\.\.\./);
  assert.match(go, /GOOS=windows GOARCH=amd64 go build \.\/\.\.\./);
  assert.match(go, /GOOS=windows GOARCH=arm64 go build \.\/\.\.\./);

  const desktop = jobBlock(ci, "desktop");
  assert.match(desktop, /runs-on: \$\{\{ matrix\.os \}\}/);
  const linux = matrixEntry(desktop, "os: ubuntu-24.04");
  assert.match(linux, /target: linux/);
  assert.equal(linux.includes("arch:"), false);
  assert.match(desktop, /test -x "\$output_dir\/linux-unpacked\/resources\/agent\/device-state-console-agent"/);
  assert.match(desktop, /test -x "\$output_dir\/linux-unpacked\/resources\/agent\/device-state-console-agent-backend"/);

  const x64 = matrixEntry(desktop, "os: windows-latest");
  assert.match(x64, /target: windows/);
  assert.match(x64, /arch: x64/);
  assert.match(x64, /goarch: amd64/);
  assert.match(x64, /rid: win-x64/);
  assert.match(x64, /unpacked: win-unpacked/);
  const arm64 = matrixEntry(desktop, "os: windows-11-arm");
  assert.match(arm64, /target: windows/);
  assert.match(arm64, /arch: arm64/);
  assert.match(arm64, /goarch: arm64/);
  assert.match(arm64, /rid: win-arm64/);
  assert.match(arm64, /unpacked: win-arm64-unpacked/);

  const setupDotnet = stepBlock(desktop, "Setup .NET for Windows desktop bundle");
  assert.match(setupDotnet, /if: matrix\.target == 'windows'/);

  const agentBuild = stepBlock(desktop, "Build Windows desktop Agent bundle");
  assert.match(agentBuild, /if: matrix\.target == 'windows'/);
  assert.match(agentBuild, /\$env:GOOS = "windows"/);
  assert.match(agentBuild, /\$env:GOARCH = "\$\{\{ matrix\.goarch \}\}"/);
  assert.match(agentBuild, /guanlan-agent\.exe/);

  const x64Assets = stepBlock(desktop, "Add Windows hardware sensor probe and monitor assets (x64)");
  assert.match(x64Assets, /if: matrix\.target == 'windows' && matrix\.arch == 'x64'/);
  assert.match(x64Assets, /-r \$\{\{ matrix\.rid \}\}/);
  assert.match(x64Assets, /Copy-Item -Path "agents\/windows-hardware" -Destination "release\/desktop-agent\/windows-hardware" -Recurse -Force/);
  assert.match(x64Assets, /node scripts\/verify-windows-hardware-integrity\.mjs\n/);
  assert.equal(x64Assets.includes("--arch arm64"), false);

  const arm64Assets = stepBlock(desktop, "Add Windows ARM64 hardware sensor probe without x64 hardware assets");
  assert.match(arm64Assets, /if: matrix\.target == 'windows' && matrix\.arch == 'arm64'/);
  assert.match(arm64Assets, /-r \$\{\{ matrix\.rid \}\}/);
  assert.equal(arm64Assets.includes('Copy-Item -Path "agents/windows-hardware"'), false);
  assert.match(arm64Assets, /Test-Path -LiteralPath "release\/desktop-agent\/windows-hardware"/);
  assert.match(arm64Assets, /node scripts\/verify-windows-hardware-integrity\.mjs --arch arm64 release\/desktop-agent/);

  const smoke = stepBlock(desktop, "Electron package smoke test (Windows)");
  assert.match(smoke, /if: matrix\.target == 'windows'/);
  assert.match(smoke, /electron-builder --win dir --publish never "--config\.directories\.output=\$outputDir" --\$\{\{ matrix\.arch \}\}/);
  assert.match(smoke, /\$unpacked = Join-Path \$outputDir "\$\{\{ matrix\.unpacked \}\}"/);
  assert.match(smoke, /node scripts\/verify-electron-artifact-version\.mjs \$unpacked \$version/);
  assert.match(smoke, /node scripts\/verify-windows-desktop-package\.mjs \$unpacked \$\{\{ matrix\.arch \}\}/);
  assert.match(smoke, /if \("\$\{\{ matrix\.arch \}\}" -eq "x64"\)/);
  assert.match(smoke, /node scripts\/verify-windows-hardware-integrity\.mjs --arch arm64 \$unpacked/);

  assert.equal((desktop.match(/Copy-Item -Path "agents\/windows-hardware"/g) ?? []).length, 1);
  assert.equal((desktop.match(/Get-AuthenticodeSignature/g) ?? []).length, 0);
  assert.equal((desktop.match(/--arch arm64/g) ?? []).length, 2);
});

test("ci keeps stable job IDs wired to the unchanged gate profile", () => {
  const ci = read(".github/workflows/ci.yml");
  const gate = jobBlock(ci, "gate");
  assert.match(gate, /GATE_PROFILE: ci/);
  assert.match(gate, /NEEDS_JSON: \$\{\{ toJSON\(needs\) \}\}/);
  for (const job of ["scope", "verify", "go", "android", "windows-gui", "desktop", "web-visual", "electron-visual", "gate"]) {
    assert.match(ci, new RegExp(`^  ${job}:\\n`, "m"), `missing ci job ${job}`);
  }
  for (const job of GATE_PROFILES.ci) {
    assert.match(gate, new RegExp(`\\b${job}\\b`), `ci gate must account for ${job}`);
  }
  assert.equal(gate.includes("windows-11-arm"), false);

  // The legacy WinUI bundle job stays x64-only; the unified Electron job owns ARM64.
  const legacyWindowsGui = jobBlock(ci, "windows-gui");
  assert.match(legacyWindowsGui, /runs-on: windows-latest/);
  assert.equal(legacyWindowsGui.includes("windows-11-arm"), false);
  assert.equal(legacyWindowsGui.includes("matrix."), false);
});

test("iOS archives verify versions without saving an unused pnpm cache", () => {
  for (const file of ["ios", "release-test"]) {
    const archive = jobBlock(read(".github/workflows/" + file + ".yml"), "ios");
    assert.match(archive, /node scripts\/verify-version\.mjs/);
    assert.doesNotMatch(archive, /cache: pnpm|pnpm\/action-setup/);
  }
  const tests = jobBlock(read(".github/workflows/ios.yml"), "simulators");
  assert.match(tests, /pnpm --filter @dsc\/server\.\.\. install --frozen-lockfile/);
  assert.match(tests, /cache: pnpm/);
});

test("route Apple workloads by measured load and isolate installation on disposable hosts", () => {
  const selector = read(".github/workflows/apple-runner.yml");
  assert.match(selector, /sysctl -n vm\.loadavg/);
  assert.match(selector, /n <= 12\.0/);
  assert.match(selector, /author_association == 'OWNER'/);
  assert.doesNotMatch(selector, /actions\/checkout/);
  const mac = read(".github/workflows/macos-native.yml");
  assert.match(mac, /macos-latest["']+\s+arch: arm64/);
  assert.match(stepBlock(mac, "Install and verify LaunchDaemon lifecycle on ephemeral runner"),
    /runner\.environment == 'github-hosted'/);
  assert.match(jobBlock(mac, "lifecycle"), /runs-on: macos-latest/);
  assert.match(stepBlock(mac, "Run Electron visual regression on macOS"), /runner\.environment == 'github-hosted'/);
  const visual = stepBlock(mac, "Run Electron visual regression on the packaged x64 app");
  assert.match(visual, /-verify_arch x86_64/);
  assert.match(visual, /node scripts\/electron-visual-regression\.cjs .*"\$executable"/);
  assert.match(jobBlock(read(".github/workflows/ios.yml"), "simulators"), /runs-on: macos-latest/);
  assert.match(selector, /labels='"macos-26"'/);
  for (const file of ["ios", "release-test", "macos-native"]) {
    assert.match(read(".github/workflows/" + file + ".yml"), /uses: \.\/.github\/workflows\/apple-runner\.yml/);
  }
  assert.match(read("ios/scripts/archive.sh"), /DSC_RELEASE_CHANNEL="\$DSC_RELEASE_CHANNEL"/);
  assert.match(read(".github/workflows/website.yml"), /!contains\(github.event.head_commit.message, '\[no website deploy\]'\)/);
});

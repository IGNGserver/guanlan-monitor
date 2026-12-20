import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const desktopPackagePath = path.join(root, "apps", "desktop", "package.json");
const installerPath = path.join(root, "apps", "desktop", "build", "installer.nsh");
const releaseWorkflowPath = path.join(root, ".github", "workflows", "release-test.yml");
const desktopPackage = JSON.parse(fs.readFileSync(desktopPackagePath, "utf8"));
const installer = fs.readFileSync(installerPath, "utf8");
const releaseWorkflow = fs.readFileSync(releaseWorkflowPath, "utf8");
const win = desktopPackage.build?.win ?? {};
const nsis = desktopPackage.build?.nsis ?? {};
const portable = desktopPackage.build?.portable ?? {};
const pawnIoDetectionIndex = installer.indexOf("Call DSC_DetectPawnIO");
const pawnIoSetupIndex = installer.indexOf('PawnIO_setup.exe" -install -silent');

const SETUP_ARTIFACT_NAME = "DeviceStateConsole-Windows-Setup-v${version}-${arch}.${ext}";
const PORTABLE_ARTIFACT_NAME = "DeviceStateConsole-Windows-Portable-v${version}-${arch}.${ext}";
const ARTIFACT_VERSION_FIXTURE = "0.0.0-test";

function normalizeArchs(value) {
  const list = Array.isArray(value) ? value : value == null ? [] : [value];
  return [...new Set(list.map((arch) => String(arch).toLowerCase()))].sort();
}

function collectTargetArchs(targets) {
  const entries = Array.isArray(targets) ? targets : targets == null ? [] : [targets];
  const result = new Map();
  for (const entry of entries) {
    if (typeof entry === "string") {
      result.set(entry, []);
      continue;
    }
    if (entry && typeof entry === "object" && typeof entry.target === "string") {
      result.set(entry.target, normalizeArchs(entry.arch));
    }
  }
  return result;
}

function expandArtifactName(pattern, arch, ext = "exe") {
  return pattern
    .replaceAll("${version}", ARTIFACT_VERSION_FIXTURE)
    .replaceAll("${arch}", arch)
    .replaceAll("${ext}", ext);
}

// Minimal NSIS preprocessor evaluator for the conditionals used by
// installer.nsh. electron-builder compiles a pure x64 installer with APP_64,
// a pure ARM64 installer with APP_ARM64, and a universal installer with both.
function stripNsisComment(line) {
  let inQuotes = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (char === ";" || char === "#") && (index === 0 || /\s/.test(line[index - 1]))) {
      return line.slice(0, index);
    }
  }
  return line;
}

function collectActiveNsisLines(source, initialDefines, insertedMacros) {
  const trackedSymbols = new Set(["APP_64", "APP_ARM64", "DSC_ARM64_ONLY", "BUILD_UNINSTALLER"]);
  const defined = new Set(initialDefines);
  const macros = new Map();
  const active = [];
  const stack = [];
  let currentActive = true;
  let recording = null;

  function emit(rawLine) {
    const text = stripNsisComment(rawLine);
    if (text.trim() === "") return;
    active.push(text);
  }

  function processLine(rawLine) {
    const trimmed = rawLine.trim();
    if (recording) {
      if (/^!macroend\b/i.test(trimmed)) {
        macros.set(recording.name, recording.lines);
        recording = null;
      } else if (/^!macro\s+/i.test(trimmed)) {
        throw new Error("Nested NSIS macro definitions are not supported by the verifier.");
      } else {
        recording.lines.push(rawLine);
      }
      return;
    }
    const macroStart = /^!macro\s+([A-Za-z0-9_]+)\b/i.exec(trimmed);
    if (macroStart) {
      recording = { name: macroStart[1].toLowerCase(), lines: [] };
      return;
    }
    if (/^!macroend\b/i.test(trimmed)) {
      throw new Error("Unexpected !macroend in installer.nsh.");
    }
    const directive = /^!(ifdef|ifndef|else|endif|define|undef)\b\s*([A-Za-z0-9_]*)/i.exec(trimmed);
    if (directive) {
      const keyword = directive[1].toLowerCase();
      const symbol = directive[2];
      if (keyword === "ifdef" || keyword === "ifndef") {
        const condition = keyword === "ifdef" ? defined.has(symbol) : !defined.has(symbol);
        stack.push({ parentActive: currentActive, condition });
        currentActive = currentActive && condition;
        return;
      }
      if (keyword === "else") {
        const frame = stack[stack.length - 1];
        if (!frame) throw new Error("Unexpected !else in installer.nsh.");
        currentActive = frame.parentActive && !frame.condition;
        return;
      }
      if (keyword === "endif") {
        const frame = stack.pop();
        if (!frame) throw new Error("Unexpected !endif in installer.nsh.");
        currentActive = frame.parentActive;
        return;
      }
      if (currentActive && trackedSymbols.has(symbol)) {
        if (keyword === "define") defined.add(symbol);
        else defined.delete(symbol);
      }
      return;
    }
    const insert = /^!insertmacro\s+([A-Za-z0-9_]+)\b/i.exec(trimmed);
    if (insert) {
      if (!currentActive) return;
      const name = insert[1].toLowerCase();
      const body = macros.get(name);
      if (!body) throw new Error(`Unknown NSIS macro referenced in installer.nsh: ${insert[1]}`);
      const depthBefore = stack.length;
      for (const line of body) processLine(line);
      if (stack.length !== depthBefore) throw new Error(`Unbalanced NSIS conditionals in macro ${insert[1]}.`);
      return;
    }
    if (currentActive) emit(rawLine);
  }

  for (const rawLine of source.split(/\r?\n/)) processLine(rawLine);
  if (recording) throw new Error("Unterminated !macro in installer.nsh.");
  if (stack.length !== 0) throw new Error(`Unbalanced NSIS preprocessor conditionals: ${stack.length} unclosed.`);

  // Expand the requested custom macros so the emitted lines mirror an
  // installer or uninstaller build of electron-builder's NSIS templates.
  for (const macroName of insertedMacros) {
    if (!macros.has(macroName)) continue;
    for (const line of macros.get(macroName)) processLine(line);
  }
  if (stack.length !== 0) throw new Error(`Unbalanced NSIS preprocessor conditionals after macro expansion: ${stack.length} unclosed.`);
  return { activeLines: active, activeText: active.join("\n"), defined };
}

function findLogicIfBlocks(activeLines) {
  const blocks = [];
  const stack = [];
  activeLines.forEach((line, index) => {
    const trimmed = line.trim();
    if (/^\$\{If(?:Not)?\}/.test(trimmed)) {
      stack.push({ start: index, header: trimmed, body: [] });
      return;
    }
    if (/^\$\{EndIf\}$/.test(trimmed)) {
      const block = stack.pop();
      if (!block) throw new Error("Unbalanced ${If}/${EndIf} blocks in installer.nsh.");
      block.end = index;
      blocks.push(block);
      return;
    }
    for (const block of stack) block.body.push({ line, index });
  });
  if (stack.length !== 0) throw new Error(`Unbalanced \${If}/\${EndIf} blocks in installer.nsh: ${stack.length} unclosed.`);
  return blocks.sort((left, right) => left.start - right.start);
}

function stripQuotedSegments(line) {
  let result = "";
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === quote) quote = null;
      result += " ";
    } else if (char === '"' || char === "'" || char === "`") {
      quote = char;
      result += " ";
    } else {
      result += char;
    }
  }
  return result;
}

// NSIS is compiled with -WX by electron-builder, so unreferenced variables and
// labels are fatal warnings. Verify the expanded custom script pieces do not
// leave any unused declarations behind in any build mode.
function findUnusedLabels(activeLines) {
  const declarations = [];
  activeLines.forEach((line, index) => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*):\s*$/.exec(line);
    if (match) declarations.push({ name: match[1], index });
  });
  const unused = [];
  for (const { name, index } of declarations) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, "i");
    if (!activeLines.some((line, lineIndex) => lineIndex !== index && pattern.test(line))) unused.push(name);
  }
  return unused;
}

function findUnusedVars(activeLines) {
  const declarations = [];
  activeLines.forEach((line, index) => {
    const match = /^\s*Var\s+(?:\/GLOBAL\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*$/i.exec(line);
    if (match) declarations.push({ name: match[1], index });
  });
  const tokenLines = activeLines.map((line, index) => ({ index, text: stripQuotedSegments(line) }));
  const unused = [];
  for (const { name, index } of declarations) {
    // Variables interpolated inside a string literal do not count as a
    // reference for NSIS's DW_VAR_NOREF warning.
    const pattern = new RegExp(`\\$${name}(?![A-Za-z0-9_])`, "i");
    if (!tokenLines.some(({ index: lineIndex, text }) => lineIndex !== index && pattern.test(text))) unused.push(name);
  }
  return unused;
}

function findDanglingGotos(activeLines) {
  const labels = new Set(
    activeLines
      .map((line) => /^([A-Za-z_][A-Za-z0-9_]*):\s*$/.exec(line.trim()))
      .filter(Boolean)
      .map((match) => match[1].toLowerCase())
  );
  const dangling = [];
  for (const line of activeLines) {
    const match = /\bGoto\s+([A-Za-z_][A-Za-z0-9_]*)\b/i.exec(line);
    if (match && !labels.has(match[1].toLowerCase())) dangling.push(match[1]);
  }
  return [...new Set(dangling)];
}

const INSTALLER_MACROS = ["customheader", "custominit", "custominstall"];
const UNINSTALLER_MACROS = ["customuninstall"];
const x64Gating = collectActiveNsisLines(installer, ["APP_64"], INSTALLER_MACROS);
const arm64Gating = collectActiveNsisLines(installer, ["APP_ARM64"], INSTALLER_MACROS);
const universalGating = collectActiveNsisLines(installer, ["APP_64", "APP_ARM64"], INSTALLER_MACROS);
const x64Uninstaller = collectActiveNsisLines(installer, ["BUILD_UNINSTALLER", "APP_64"], UNINSTALLER_MACROS);
const arm64Uninstaller = collectActiveNsisLines(installer, ["BUILD_UNINSTALLER", "APP_ARM64"], UNINSTALLER_MACROS);
// Validate ${If}/${EndIf} balance in every installer mode.
findLogicIfBlocks(x64Gating.activeLines);
findLogicIfBlocks(arm64Gating.activeLines);
const universalBlocks = findLogicIfBlocks(universalGating.activeLines);
const unusedLabelsByMode = {
  x64: findUnusedLabels(x64Gating.activeLines),
  arm64: findUnusedLabels(arm64Gating.activeLines),
  universal: findUnusedLabels(universalGating.activeLines),
  uninstallerX64: findUnusedLabels(x64Uninstaller.activeLines),
  uninstallerArm64: findUnusedLabels(arm64Uninstaller.activeLines),
};
const unusedVarsByMode = {
  x64: findUnusedVars(x64Gating.activeLines),
  arm64: findUnusedVars(arm64Gating.activeLines),
  universal: findUnusedVars(universalGating.activeLines),
};

const universalArm64Guards = universalBlocks.filter((block) => /\$\{IsNativeARM64\}/.test(block.header));
const universalPawnIoGuard = universalArm64Guards.find((block) => block.body.some(({ line }) => /\bGoto\s+dsc_skip_pawnio_install\b/i.test(line)));
const universalHelperGuard = universalArm64Guards.find((block) => block.body.some(({ line }) => /\bGoto\s+dsc_skip_hardware_sensor_helper\b/i.test(line)));
const universalPawnIoSetupIndex = universalGating.activeLines.findIndex((line) => /PawnIO_setup\.exe"\s+-install\s+-silent/.test(line));
const universalPawnIoDetectionIndex = universalGating.activeLines.findIndex((line) => /\bCall\s+DSC_DetectPawnIO\b/.test(line));
const universalHelperInstallIndex = universalGating.activeLines.findIndex((line) => /\binstall-hardware-helper\b/.test(line));
const universalContains = (block, pattern) => block.body.some(({ line }) => pattern.test(line));
const HELPER_INSTALL_PATTERN = /(?<!un)install-hardware-helper/;

function blockContainsIndex(block, index) {
  return block.start <= index && index <= block.end;
}

const targetArchs = collectTargetArchs(win.target);
const setupArtifactNames = ["x64", "arm64"].map((arch) => expandArtifactName(nsis.artifactName ?? win.artifactName, arch));
const portableArtifactNames = ["x64", "arm64"].map((arch) => expandArtifactName(portable.artifactName, arch));

const checks = [
  [desktopPackage.build?.productName === "观澜", "Electron product name must remain 观澜."],
  [desktopPackage.build?.appId === "org.igng.devicestateconsole", "Electron appId must remain stable."],
  [String(nsis.guid).toUpperCase() === "E7EC0D43-10D7-4D88-BB80-6F1E901C3E7A", "NSIS GUID must match the previous installer."],
  [nsis.oneClick === false, "The installer must remain an assisted installer."],
  [nsis.perMachine === true, "The installer must be per-machine."],
  [nsis.allowToChangeInstallationDirectory === false, "The installation directory must be fixed."],
  [nsis.runAfterFinish === true, "The installer must retain the post-install launch flow."],
  [nsis.include === "build/installer.nsh", "The compatibility NSIS include must be enabled."],
  [nsis.shortcutName === "观澜", "The shortcut name must remain 观澜."],
  [nsis.createStartMenuShortcut === true, "The Start Menu shortcut must be enabled."],

  // Arch-suffixed artifact names and explicit x64+arm64 targets. The arch macro
  // is mandatory: without it x64 and arm64 builds would collide on one file.
  [win.artifactName === SETUP_ARTIFACT_NAME, "win.artifactName must use the arch-suffixed Windows Setup name."],
  [nsis.artifactName === SETUP_ARTIFACT_NAME, "nsis.artifactName must use the arch-suffixed Windows Setup name."],
  [portable.artifactName === PORTABLE_ARTIFACT_NAME, "portable.artifactName must use the arch-suffixed Windows Portable name."],
  [win.artifactName.includes("-${arch}.${ext}") && nsis.artifactName.includes("-${arch}.${ext}") && portable.artifactName.includes("-${arch}.${ext}"), "Windows artifact names must keep the -${arch}.${ext} suffix."],
  [targetArchs.get("nsis")?.join(",") === "arm64,x64", "win.target must declare the nsis target for both x64 and arm64."],
  [targetArchs.get("portable")?.join(",") === "arm64,x64", "win.target must declare the portable target for both x64 and arm64."],
  [[...targetArchs.values()].every((archs) => archs.join(",") === "arm64,x64"), "Every explicit Windows target must build both x64 and arm64."],
  [nsis.buildUniversalInstaller === false && portable.buildUniversalInstaller === false, "Per-arch installers must not also emit an unsuffixed universal artifact that collides with the -x64/-arm64 names."],
  [setupArtifactNames.join(",") === "DeviceStateConsole-Windows-Setup-v0.0.0-test-x64.exe,DeviceStateConsole-Windows-Setup-v0.0.0-test-arm64.exe", "Expanded NSIS artifact names must be per-arch with no collisions."],
  [portableArtifactNames.join(",") === "DeviceStateConsole-Windows-Portable-v0.0.0-test-x64.exe,DeviceStateConsole-Windows-Portable-v0.0.0-test-arm64.exe", "Expanded portable artifact names must be per-arch with no collisions."],
  [new Set([...setupArtifactNames, ...portableArtifactNames]).size === 4, "All expanded x64/arm64 Setup and Portable artifact names must be unique."],
  [["package:windows", "package:windows:x64", "package:windows:arm64"].every((name) => typeof desktopPackage.scripts?.[name] === "string"), "Per-arch Windows packaging scripts must be present."],
  [desktopPackage.scripts?.["package:windows"]?.includes("--x64") && desktopPackage.scripts?.["package:windows"]?.includes("--arm64"), "package:windows must build both x64 and arm64."],
  [desktopPackage.scripts?.["package:windows:x64"]?.includes("--x64") && !desktopPackage.scripts?.["package:windows:x64"]?.includes("--arm64"), "package:windows:x64 must build only x64."],
  [desktopPackage.scripts?.["package:windows:arm64"]?.includes("--arm64") && !desktopPackage.scripts?.["package:windows:arm64"]?.includes("--x64"), "package:windows:arm64 must build only arm64."],

  [installer.includes("DeviceStateConsoleAgent"), "The legacy installation directory must be referenced."],
  [installer.includes("E7EC0D43-10D7-4D88-BB80-6F1E901C3E7A"), "The legacy Inno GUID must be referenced."],
  [installer.includes("$PROGRAMFILES64\\DeviceStateConsoleAgent"), "The previous fixed Program Files path must be enforced."],
  [installer.includes("$PROGRAMFILES64\\Device State Console"), "The current incorrect Electron path must be migrated."],
  [installer.includes("!macro customInit"), "The installer initialization hook must be present."],
  [installer.includes("!define DSC_WINDOW_TITLE") && installer.includes("FindWindow $0 \"\" \"${DSC_WINDOW_TITLE}\""), "The installer must detect the existing Guanlan window."],
  [installer.includes("IsWindowVisible"), "The installer must distinguish a visible window from a tray-only instance."],
  [installer.includes("GetDlgItem $0 $HWNDPARENT 1203"), "The installer must hide the finish-page launch checkbox through the NSIS dialog handle."],
  [installer.includes("nsExec::Exec"), "Process cleanup must use the hidden nsExec runner."],
  [installer.includes("resources\\agent\\windows-hardware\\pawnio\\PawnIO_setup.exe") && installer.includes("-install -silent"), "The Windows GUI installer must install the bundled PawnIO driver silently on x64."],
  [installer.includes("Function DSC_DetectPawnIO") && installer.includes('"$SYSDIR\\sc.exe" query PawnIO') && installer.includes("DSC_PAWNIO_UNINSTALL_KEY") && installer.includes('IfFileExists "$1\\uninstall.exe"'), "The installer must verify an existing shared PawnIO service or official installation before invoking setup."],
  [pawnIoDetectionIndex >= 0 && pawnIoSetupIndex >= 0 && pawnIoDetectionIndex < pawnIoSetupIndex, "The existing PawnIO check must run before the bundled setup."],
  [installer.includes('${If} $0 == 3010') && installer.includes("SetRebootFlag true"), "PawnIO reboot-required success must not abort the installer."],
  [installer.includes('${ElseIf} $0 == 183') && installer.includes('Call DSC_DetectPawnIO\n    ${If} $DSC_PAWNIO_STATE == ""'), "PawnIO ERROR_ALREADY_EXISTS must be accepted only after an installed-driver check."],
  [installer.includes('${ElseIf} $0 != 0\n    MessageBox MB_ICONSTOP|MB_OK') && installer.includes("    Abort\n  ${EndIf}\ndsc_skip_pawnio_install:"), "Unrecognized PawnIO installation failures must abort the installer."],

  // ARM64 gating (docs/WINDOWS_ARM64.md): the bundled PawnIO/LHM kernel-sensor
  // stack is x64-only for this product, so pure ARM64 builds exclude the PawnIO
  // setup/detection and the SYSTEM hardware-sensor helper install at compile
  // time. Universal builds (APP_64 + APP_ARM64) keep the code but gate it at
  // runtime with ${IsNativeARM64}; x64 builds keep the original flow without
  // runtime guards.
  [installer.includes("!ifdef APP_ARM64\n  !ifndef APP_64\n    !define DSC_ARM64_ONLY\n  !endif\n!endif"), "installer.nsh must derive DSC_ARM64_ONLY from APP_ARM64 without APP_64."],
  [arm64Gating.defined.has("DSC_ARM64_ONLY"), "Pure ARM64 installer must define DSC_ARM64_ONLY at compile time."],
  [!x64Gating.defined.has("DSC_ARM64_ONLY") && !universalGating.defined.has("DSC_ARM64_ONLY"), "x64 and universal installers must not define DSC_ARM64_ONLY."],
  [!arm64Gating.activeText.includes("PawnIO_setup.exe"), "ARM64 installer must not compile the x64-only PawnIO setup invocation."],
  [!arm64Gating.activeText.includes("Call DSC_DetectPawnIO") && !arm64Gating.activeText.includes("Function DSC_DetectPawnIO"), "ARM64 installer must not compile PawnIO detection."],
  [!HELPER_INSTALL_PATTERN.test(arm64Gating.activeText), "ARM64 installer must not compile the SYSTEM hardware-sensor helper install."],
  [arm64Gating.activeText.includes("uninstall-hardware-helper"), "ARM64 installer should clean up any stale hardware-sensor helper registration."],
  [findDanglingGotos(arm64Gating.activeLines).length === 0, "ARM64 installer preprocessor branches must not leave dangling Goto targets."],
  [x64Gating.activeText.includes("PawnIO_setup.exe") && x64Gating.activeText.includes("Call DSC_DetectPawnIO") && x64Gating.activeText.includes("Function DSC_DetectPawnIO") && HELPER_INSTALL_PATTERN.test(x64Gating.activeText), "x64 installer must keep PawnIO setup/detection and the SYSTEM hardware-sensor helper install."],
  [!x64Gating.activeText.includes("IsNativeARM64"), "x64 installer flow must stay identical without ARM64 runtime gating."],
  [findDanglingGotos(x64Gating.activeLines).length === 0, "x64 installer must not have dangling Goto targets."],
  [universalArm64Guards.length >= 2, "Universal installer must keep runtime ${IsNativeARM64} guards for the x64-only hardware paths."],
  [Boolean(universalPawnIoGuard), "Universal installer must guard PawnIO detection/setup with ${IsNativeARM64}."],
  [Boolean(universalHelperGuard), "Universal installer must guard the SYSTEM hardware-sensor helper install with ${IsNativeARM64}."],
  [universalPawnIoGuard && universalPawnIoGuard.start < universalPawnIoDetectionIndex && universalPawnIoDetectionIndex < universalPawnIoSetupIndex, "Universal installer must skip PawnIO detection and setup before reaching them on ARM64."],
  [universalPawnIoGuard && !universalPawnIoGuard.body.some(({ line }) => /PawnIO_setup\.exe|Call\s+DSC_DetectPawnIO/.test(line) || HELPER_INSTALL_PATTERN.test(line)), "Universal ARM64 PawnIO guard must jump over setup/detection instead of running it."],
  [universalHelperGuard && universalHelperGuard.start < universalHelperInstallIndex && !blockContainsIndex(universalHelperGuard, universalHelperInstallIndex), "Universal installer must skip the helper install on ARM64 before reaching it."],
  [universalHelperGuard && universalContains(universalHelperGuard, /uninstall-hardware-helper/), "Universal ARM64 helper guard must clean up a stale helper task via uninstall-hardware-helper."],
  [findDanglingGotos(universalGating.activeLines).length === 0, "Universal installer preprocessor branches must not leave dangling Goto targets."],
  [findDanglingGotos(x64Uninstaller.activeLines).length === 0 && findDanglingGotos(arm64Uninstaller.activeLines).length === 0, "Uninstaller preprocessor branches must not leave dangling Goto targets."],
  [Object.values(unusedVarsByMode).every((names) => names.length === 0), `NSIS -WX would fail on unreferenced variables: ${JSON.stringify(unusedVarsByMode)}`],
  [Object.values(unusedLabelsByMode).every((names) => names.length === 0), `NSIS -WX would fail on unused labels: ${JSON.stringify(unusedLabelsByMode)}`],

  [releaseWorkflow.includes("Silently install, reinstall and verify Windows GUI setup") && releaseWorkflow.includes("$reinstaller = Start-Process"), "The Windows release job must exercise silent reinstallation over an existing PawnIO installation."],
  [!/(?<!:)\b(?:ExecWait|Exec)\s+['"][^'\n]*taskkill\.exe/i.test(installer), "taskkill must not be launched through a visible Exec/ExecWait command."],
  [installer.includes("!macro customInstall"), "The installer migration hook must be present."],
  [installer.includes("!macro customFinishPage\n!ifndef BUILD_UNINSTALLER"), "The installer finish page customization must be scoped at macro expansion time."],
  [installer.includes("!undef MUI_FINISHPAGE_RUN\n  !endif\n!endif\n!macroend"), "The installer finish page conditional must be closed before the macro ends."],
  [installer.includes("--dsc-installer-restore=window"), "The installer must restore a previously visible window."],
  [installer.includes("--dsc-installer-restore=tray"), "The installer must restore a previously tray-only instance."],
  [installer.includes("!macro customUnInstall"), "The uninstall cleanup hook must be present."],
  [installer.includes("DeleteRegKey"), "The obsolete installer registrations must be cleaned."],
];

for (const [condition, message] of checks) {
  if (!condition) {
    throw new Error(message);
  }
}

console.log("Windows installer compatibility check passed (x64 + ARM64 gating verified, no unused NSIS vars/labels).");

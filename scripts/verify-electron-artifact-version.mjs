import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUPPORTED_ARCHS = ["x64", "arm64"];
const DEFAULT_UNPACKED_DIRS = {
  x64: "release/windows-desktop/win-unpacked",
  arm64: "release/windows-desktop/win-arm64-unpacked",
};

function parseArguments(argv) {
  let arch = "x64";
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--arch") {
      const value = argv[index + 1];
      if (value == null) throw new Error("--arch requires x64 or arm64.");
      arch = value;
      index += 1;
    } else if (argument.startsWith("--arch=")) {
      arch = argument.slice("--arch=".length);
    } else if (argument.startsWith("--")) {
      throw new Error(`Unknown option: ${argument}`);
    } else {
      positional.push(argument);
    }
  }
  arch = arch.trim().toLowerCase();
  if (!SUPPORTED_ARCHS.includes(arch)) {
    throw new Error(`Unsupported architecture: ${arch} (expected one of: ${SUPPORTED_ARCHS.join(", ")})`);
  }
  return { arch, positional };
}

let parsedArguments;
try {
  parsedArguments = parseArguments(process.argv.slice(2));
} catch (error) {
  console.error(`❌ Electron artifact version: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const { arch, positional } = parsedArguments;
// electron-builder unpacks x64 to win-unpacked and arm64 to win-arm64-unpacked
// (defaultArch is x64). An explicit directory always wins, so workflow calls
// such as `verify-electron-artifact-version.mjs <unpacked-dir> <version>` and
// installed Program Files paths keep working for both architectures.
const artifactRoot = path.resolve(positional[0] ?? DEFAULT_UNPACKED_DIRS[arch]);
const expectedVersion = (positional[1] ?? fs.readFileSync(path.join(projectRoot, "VERSION"), "utf8")).trim();

if (!expectedVersion) {
  console.error("❌ Electron artifact version: expected version is empty.");
  process.exit(1);
}

const asarPath = fs.statSync(artifactRoot, { throwIfNoEntry: false })?.isDirectory()
  ? path.join(artifactRoot, "resources", "app.asar")
  : artifactRoot;
const unpackedManifestPath = path.join(artifactRoot, "resources", "app", "package.json");
const directManifestPath = path.join(artifactRoot, "package.json");

function assertManifestVersion(manifestPath) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.version !== expectedVersion) {
    throw new Error(`manifest ${manifestPath} reports ${manifest.version ?? "no version"}, expected ${expectedVersion}`);
  }
  console.log(`[verify:electron-artifact-version] ${path.relative(projectRoot, manifestPath)} reports ${expectedVersion}.`);
}

try {
  if (fs.existsSync(unpackedManifestPath)) {
    assertManifestVersion(unpackedManifestPath);
    process.exit(0);
  }
  if (fs.existsSync(directManifestPath) && fs.statSync(artifactRoot).isDirectory()) {
    assertManifestVersion(directManifestPath);
    process.exit(0);
  }
  if (!fs.existsSync(asarPath)) {
    throw new Error(`Electron app.asar not found at ${asarPath}`);
  }
  const asarText = fs.readFileSync(asarPath).toString("latin1");
  const escapedVersion = expectedVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const versionPattern = new RegExp(`\"version\"\\s*:\\s*\"${escapedVersion}\"`);
  if (!versionPattern.test(asarText)) {
    throw new Error(`resources/app.asar does not contain package version ${expectedVersion}`);
  }
  console.log(`[verify:electron-artifact-version] ${path.relative(projectRoot, asarPath)} contains package version ${expectedVersion}.`);
} catch (error) {
  console.error(`❌ Electron artifact version: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

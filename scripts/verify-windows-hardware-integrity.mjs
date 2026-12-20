import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");

export const DEFAULT_PAWNIO_BINARY = path.join(repoRoot, "agents", "windows-hardware", "pawnio", "PawnIO_setup.exe");
export const PAWNIO_SOURCE_METADATA_PATH = path.join(repoRoot, "agents", "windows-hardware", "pawnio", "PawnIO_setup.exe.source.json");
export const PAWNIO_SHA256_SIDECAR_PATH = path.join(repoRoot, "agents", "windows-hardware", "pawnio", "PawnIO_setup.exe.sha256");

const PE_MACHINE_AMD64 = 0x8664;
const PE_MACHINE_ARM64 = 0xaa64;
const RCDATA_RESOURCE_TYPE = 10;
const PAWNIO_CABINET_RESOURCE_ID = 105;
const NESTED_SIGNATURE_OID_DER = Buffer.from("060a2b060104018237020401", "hex"); // 1.3.6.1.4.1.311.2.4.1
const WINDOWS_HARDWARE_SEGMENT = "windows-hardware";

/**
 * Pinned PawnIO 2.2.0 evidence. The top-level digest is the official x64
 * installer asset; the embedded block pins the ARM64 driver package carried
 * inside that same installer (see docs/WINDOWS_ARM64.md). The ARM64 driver is
 * verified and recorded as upstream evidence, but it is deliberately not
 * shipped or installed in our ARM64 payload.
 */
export const PAWNIO_PIN = Object.freeze({
  source: "https://github.com/namazso/PawnIO.Setup/releases/download/2.2.0/PawnIO_setup.exe",
  sha256: "1f519a22e47187f70a1379a48ca604981c4fcf694f4e65b734aaa74a9fba3032",
  architectures: Object.freeze(["x64", "arm64"]),
  embedded: Object.freeze({
    cabinet: Object.freeze({
      resource: "RCDATA/105/1033",
      compressedSha256: "f98ce0660a9e304cb83eb608f80741220578b29527aca0a94d4b4d449c1cfe8b",
      sha256: "c2f74446ddebabeeaa8a5fe36c3be3622edb4fac0635d81abba331a817f432b0",
      folderCount: 13,
      fileCount: 25,
    }),
    arm64: Object.freeze({
      variant: "signed-whcp",
      cabinetFolder: 3,
      driverFile: "PawnIO.sys",
      driverSha256: "8113d5850e4d7d2cbf7573b12a1de57f254f51b925b017e105fb558ce3a16600",
      driverPeMachine: "0xaa64",
      driverVersion: "2.2.0.0",
      driverDate: "03/11/2026",
      driverPublisher: "namazso.eu",
      driverPublisherIssuer: "GLOBALTRUST 2015 CODESIGNING 1",
      driverNestedSignature: "Microsoft Windows Hardware Compatibility Publisher",
      infFile: "PawnIO.inf",
      infArch: "ntarm64",
      infSha256: "9989a2d6985f1131dc7618cb0a4e76f5e59c4837c5057ed765b80bc979ac00cb",
      catalogFile: "pawnio.cat",
      catalogSha256: "d95848578d62d33d9eed30b7478d323611818ff6a38c43363aca58777e2f8d35",
      catalogSigner: "Microsoft Windows Hardware Compatibility Publisher",
      catalogIssuer: "Microsoft Windows Third Party Component CA 2014",
      catalogRoot: "Microsoft Root Certificate Authority 2010",
    }),
  }),
});

export const USAGE = [
  "Usage:",
  "  node scripts/verify-windows-hardware-integrity.mjs [--arch x64] [PawnIO_setup.exe]",
  "  node scripts/verify-windows-hardware-integrity.mjs --arch arm64 <bundle-root>",
  "",
  "x64   Verifies the pinned PawnIO 2.2.0 installer, source metadata, SHA-256",
  "      sidecar and embedded ARM64 driver evidence (default mode).",
  "arm64 Verifies that the bundle root contains no x64-only PawnIO or",
  "      LibreHardwareMonitor hardware assets.",
].join("\n");

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest();
}

export function sha256Hex(buffer) {
  return sha256Buffer(buffer).toString("hex");
}

export function formatPeMachine(machine) {
  return `0x${machine.toString(16).padStart(4, "0")}`;
}

function rvaToFileOffset(pe, rva) {
  for (const section of pe.sections) {
    const span = Math.max(section.virtualSize, section.sizeOfRawData);
    if (rva >= section.virtualAddress && rva < section.virtualAddress + span) {
      return section.pointerToRawData + (rva - section.virtualAddress);
    }
  }
  return -1;
}

export function parsePe(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 0x40 || buffer.toString("ascii", 0, 2) !== "MZ") {
    throw new Error("Not a PE image: missing MZ header.");
  }
  const peOffset = buffer.readUInt32LE(0x3c);
  if (peOffset + 24 > buffer.length || buffer.toString("ascii", peOffset, peOffset + 4) !== "PE\0\0") {
    throw new Error("Not a PE image: missing PE signature.");
  }
  const machine = buffer.readUInt16LE(peOffset + 4);
  const sectionCount = buffer.readUInt16LE(peOffset + 6);
  const optionalHeaderSize = buffer.readUInt16LE(peOffset + 20);
  const optionalOffset = peOffset + 24;
  if (optionalHeaderSize < 96 || optionalOffset + optionalHeaderSize > buffer.length) {
    throw new Error("Not a PE image: optional header is missing or truncated.");
  }
  const magic = buffer.readUInt16LE(optionalOffset);
  const pe32Plus = magic === 0x20b;
  if (!pe32Plus && magic !== 0x10b) {
    throw new Error(`Unsupported PE optional header magic: ${formatPeMachine(magic)}`);
  }
  const dataDirectoryOffset = optionalOffset + (pe32Plus ? 112 : 96);
  const checksumOffset = optionalOffset + 64;
  const countOffset = optionalOffset + (pe32Plus ? 108 : 92);
  const dataDirectoryCount = buffer.readUInt32LE(countOffset);
  const readDataDirectory = (index) => {
    const entryOffset = dataDirectoryOffset + index * 8;
    if (index >= dataDirectoryCount || entryOffset + 8 > optionalOffset + optionalHeaderSize) {
      return { rva: 0, size: 0 };
    }
    return { rva: buffer.readUInt32LE(entryOffset), size: buffer.readUInt32LE(entryOffset + 4) };
  };
  const securityDirectory = readDataDirectory(4);
  const resourceDirectory = readDataDirectory(2);
  const sectionTableOffset = optionalOffset + optionalHeaderSize;
  if (sectionTableOffset + sectionCount * 40 > buffer.length) {
    throw new Error("Not a PE image: section table is truncated.");
  }
  const sections = [];
  for (let index = 0; index < sectionCount; index += 1) {
    const offset = sectionTableOffset + index * 40;
    sections.push({
      name: buffer.toString("ascii", offset, offset + 8).replace(/\0+$/u, ""),
      virtualSize: buffer.readUInt32LE(offset + 8),
      virtualAddress: buffer.readUInt32LE(offset + 12),
      sizeOfRawData: buffer.readUInt32LE(offset + 16),
      pointerToRawData: buffer.readUInt32LE(offset + 20),
    });
  }
  return {
    peOffset,
    machine,
    pe32Plus,
    sectionCount,
    optionalHeaderSize,
    sections,
    checksumOffset,
    securityDirectoryOffset: dataDirectoryOffset + 4 * 8,
    securityOffset: securityDirectory.rva,
    securitySize: securityDirectory.size,
    resourceOffset: resourceDirectory.rva,
    resourceSize: resourceDirectory.size,
  };
}

/**
 * Hashes a PE image the way Authenticode catalogs do: skip the optional-header
 * checksum, the security data-directory entry and the attribute certificate
 * table itself. PawnIO's catalogs bind drivers by this digest.
 */
export function authenticodeSha256(buffer) {
  const pe = parsePe(buffer);
  const hash = createHash("sha256");
  hash.update(buffer.subarray(0, pe.checksumOffset));
  hash.update(buffer.subarray(pe.checksumOffset + 4, pe.securityDirectoryOffset));
  if (pe.securitySize === 0) {
    hash.update(buffer.subarray(pe.securityDirectoryOffset + 8));
  } else {
    if (pe.securityOffset < pe.securityDirectoryOffset + 8 || pe.securityOffset + pe.securitySize > buffer.length) {
      throw new Error("PE security directory points outside the image.");
    }
    hash.update(buffer.subarray(pe.securityDirectoryOffset + 8, pe.securityOffset));
    hash.update(buffer.subarray(pe.securityOffset + pe.securitySize));
  }
  return hash.digest();
}

export function parseResources(buffer, pe) {
  if (!pe.resourceOffset || !pe.resourceSize) return [];
  const base = rvaToFileOffset(pe, pe.resourceOffset);
  if (base < 0 || base >= buffer.length) throw new Error("PE resource directory points outside the image.");
  const resources = [];
  const walk = (directoryOffset, trail) => {
    const namedCount = buffer.readUInt16LE(base + directoryOffset + 12);
    const idCount = buffer.readUInt16LE(base + directoryOffset + 14);
    for (let index = 0; index < namedCount + idCount; index += 1) {
      const entryOffset = base + directoryOffset + 16 + index * 8;
      if (entryOffset + 8 > buffer.length) throw new Error("PE resource directory entry is truncated.");
      const nameOrId = buffer.readUInt32LE(entryOffset);
      const dataOrSubdirectory = buffer.readUInt32LE(entryOffset + 4);
      let id;
      if ((nameOrId & 0x80000000) !== 0) {
        const nameOffset = base + (nameOrId & 0x7fffffff);
        const length = buffer.readUInt16LE(nameOffset);
        id = buffer.toString("utf16le", nameOffset + 2, nameOffset + 2 + length * 2);
      } else {
        id = nameOrId;
      }
      const nextTrail = [...trail, id];
      if ((dataOrSubdirectory & 0x80000000) !== 0) {
        walk(dataOrSubdirectory & 0x7fffffff, nextTrail);
        continue;
      }
      const dataEntry = base + dataOrSubdirectory;
      const dataRva = buffer.readUInt32LE(dataEntry);
      const size = buffer.readUInt32LE(dataEntry + 4);
      const fileOffset = rvaToFileOffset(pe, dataRva);
      if (fileOffset < 0 || fileOffset + size > buffer.length) {
        throw new Error(`PE resource ${nextTrail.join("/")} points outside the image.`);
      }
      resources.push({ path: nextTrail, dataRva, size, data: buffer.subarray(fileOffset, fileOffset + size) });
    }
  };
  walk(0, []);
  return resources;
}

export function extractPawnIoInstallerCab(installerBuffer) {
  if (!Buffer.isBuffer(installerBuffer)) throw new Error("PawnIO installer payload must be a Buffer.");
  const pe = parsePe(installerBuffer);
  if (pe.machine !== PE_MACHINE_AMD64) {
    throw new Error(`PawnIO installer must be a PE32+ x64 binary (machine 0x8664), got ${formatPeMachine(pe.machine)}.`);
  }
  const resources = parseResources(installerBuffer, pe);
  const resource = resources.find((entry) => entry.path[0] === RCDATA_RESOURCE_TYPE
      && entry.path[1] === PAWNIO_CABINET_RESOURCE_ID
      && entry.path[2] === 1033)
    ?? resources.find((entry) => entry.path[0] === RCDATA_RESOURCE_TYPE && entry.path[1] === PAWNIO_CABINET_RESOURCE_ID);
  if (!resource) throw new Error("PawnIO installer is missing the embedded RCDATA/105 cabinet resource.");
  const resourcePath = `RCDATA/${resource.path[1]}/${resource.path[2]}`;
  if (typeof zlib.zstdDecompressSync !== "function") {
    throw new Error("Node.js >= 22.15 (zlib.zstdDecompressSync) is required to verify the embedded PawnIO cabinet.");
  }
  let cab;
  try {
    cab = zlib.zstdDecompressSync(resource.data);
  } catch (error) {
    throw new Error(`Failed to decompress the embedded PawnIO cabinet: ${errorMessage(error)}`);
  }
  if (cab.length < 36 || cab.toString("ascii", 0, 4) !== "MSCF") {
    throw new Error("Embedded PawnIO cabinet is not a valid MSCF archive.");
  }
  return { resourcePath, compressed: resource.data, cab };
}

export function extractCabinetFiles(cabBuffer) {
  if (!Buffer.isBuffer(cabBuffer) || cabBuffer.length < 36 || cabBuffer.toString("ascii", 0, 4) !== "MSCF") {
    throw new Error("Embedded PawnIO cabinet is not a valid MSCF archive.");
  }
  const coffFiles = cabBuffer.readUInt32LE(16);
  const folderCount = cabBuffer.readUInt16LE(26);
  const fileCount = cabBuffer.readUInt16LE(28);
  const flags = cabBuffer.readUInt16LE(30);
  if ((flags & 0x0004) !== 0) throw new Error("Multi-cabinet PawnIO archives are not supported.");
  if (36 + folderCount * 8 > cabBuffer.length || coffFiles >= cabBuffer.length) {
    throw new Error("Embedded PawnIO cabinet header is truncated.");
  }
  const folders = [];
  for (let index = 0; index < folderCount; index += 1) {
    const entryOffset = 36 + index * 8;
    const dataStart = cabBuffer.readUInt32LE(entryOffset);
    const dataBlockCount = cabBuffer.readUInt16LE(entryOffset + 4);
    const compressionType = cabBuffer.readUInt16LE(entryOffset + 6);
    if (compressionType !== 0) {
      throw new Error(`Unsupported PawnIO cabinet compression type ${compressionType} in folder ${index}.`);
    }
    const chunks = [];
    let offset = dataStart;
    for (let block = 0; block < dataBlockCount; block += 1) {
      if (offset + 8 > cabBuffer.length) throw new Error("Embedded PawnIO cabinet data block is truncated.");
      const compressedSize = cabBuffer.readUInt16LE(offset + 4);
      const uncompressedSize = cabBuffer.readUInt16LE(offset + 6);
      offset += 8;
      if (compressedSize !== uncompressedSize || offset + compressedSize > cabBuffer.length) {
        throw new Error("Embedded PawnIO cabinet data block is inconsistent.");
      }
      chunks.push(cabBuffer.subarray(offset, offset + compressedSize));
      offset += compressedSize;
    }
    folders.push(Buffer.concat(chunks));
  }
  const files = [];
  let offset = coffFiles;
  for (let index = 0; index < fileCount; index += 1) {
    if (offset + 16 > cabBuffer.length) throw new Error("Embedded PawnIO cabinet file table is truncated.");
    const size = cabBuffer.readUInt32LE(offset);
    const folderOffset = cabBuffer.readUInt32LE(offset + 4);
    const folderIndex = cabBuffer.readUInt16LE(offset + 8);
    offset += 16;
    const nameEnd = cabBuffer.indexOf(0, offset);
    if (nameEnd < 0) throw new Error("Embedded PawnIO cabinet file name is unterminated.");
    const name = cabBuffer.toString("latin1", offset, nameEnd);
    offset = nameEnd + 1;
    const folder = folders[folderIndex];
    if (!folder || folderOffset + size > folder.length) {
      throw new Error(`Embedded PawnIO cabinet file ${name} points outside folder ${folderIndex}.`);
    }
    files.push({
      name,
      folder: folderIndex,
      size,
      data: folder.subarray(folderOffset, folderOffset + size),
    });
  }
  return { folders, files };
}

export function parsePawnIoInf(infText) {
  const text = String(infText).replace(/\r\n?/gu, "\n");
  const archMatch = text.match(/\b(ntamd64|ntarm64)\b/iu);
  const driverVerMatch = text.match(/^\s*DriverVer\s*=\s*([^,\n]+)\s*,\s*([^\s;]+)/imu);
  const catalogMatch = text.match(/^\s*CatalogFile\s*=\s*([^\s;]+)/imu);
  const providerMatch = text.match(/^\s*Provider\s*=\s*"([^"]+)"/imu);
  const serviceBinaryMatch = text.match(/^\s*ServiceBinary\s*=\s*([^\s;]+)/imu);
  const defaultDestDirMatch = text.match(/^\s*DefaultDestDir\s*=\s*([^\s;]+)/imu);
  return {
    arch: archMatch ? archMatch[1].toLowerCase() : "",
    driverDate: driverVerMatch ? driverVerMatch[1].trim() : "",
    driverVersion: driverVerMatch ? driverVerMatch[2].trim() : "",
    catalogFile: catalogMatch ? catalogMatch[1].trim() : "",
    provider: providerMatch ? providerMatch[1].trim() : "",
    serviceBinary: serviceBinaryMatch ? serviceBinaryMatch[1].trim() : "",
    defaultDestDir: defaultDestDirMatch ? defaultDestDirMatch[1].trim() : "",
  };
}

export function extractPawnIoEmbeddedGroups(cabBuffer) {
  const { folders, files } = extractCabinetFiles(cabBuffer);
  const byFolder = new Map();
  for (const file of files) {
    if (!byFolder.has(file.folder)) byFolder.set(file.folder, new Map());
    byFolder.get(file.folder).set(file.name.toLowerCase(), file);
  }
  const groups = [];
  for (const folder of [...byFolder.keys()].sort((left, right) => left - right)) {
    const map = byFolder.get(folder);
    const sys = map.get("pawnio.sys");
    const inf = map.get("pawnio.inf");
    const cat = map.get("pawnio.cat");
    if (!sys || !inf || !cat) continue;
    const pe = parsePe(sys.data);
    const authHash = authenticodeSha256(sys.data);
    const infHash = sha256Buffer(inf.data);
    const infInfo = parsePawnIoInf(inf.data.toString("utf8"));
    groups.push({
      folder,
      sys: { name: sys.name, size: sys.size, data: sys.data, sha256: sha256Hex(sys.data) },
      inf: { name: inf.name, size: inf.size, data: inf.data, sha256: sha256Hex(inf.data) },
      cat: { name: cat.name, size: cat.size, data: cat.data, sha256: sha256Hex(cat.data) },
      peMachine: pe.machine,
      peMachineHex: formatPeMachine(pe.machine),
      infInfo,
      authHash,
      authHashHex: authHash.toString("hex"),
      catalogBindsDriver: cat.data.includes(authHash),
      catalogBindsInf: cat.data.includes(infHash),
    });
  }
  return { groups, folderCount: folders.length, fileCount: files.length };
}

export function verifyEmbeddedArm64PawnIo(installerBuffer, metadata = null) {
  if (metadata !== null) verifyPawnIoSourceMetadata(metadata);
  const expected = PAWNIO_PIN.embedded;
  const arm64Expected = expected.arm64;
  const { resourcePath, compressed, cab } = extractPawnIoInstallerCab(installerBuffer);
  if (resourcePath !== expected.cabinet.resource) {
    throw new Error(`PawnIO embedded cabinet resource is not pinned: expected ${expected.cabinet.resource}, got ${resourcePath}.`);
  }
  const compressedSha256 = sha256Hex(compressed);
  if (compressedSha256 !== expected.cabinet.compressedSha256) {
    throw new Error(`PawnIO embedded cabinet resource SHA-256 mismatch: ${compressedSha256}`);
  }
  const cabinetSha256 = sha256Hex(cab);
  if (cabinetSha256 !== expected.cabinet.sha256) {
    throw new Error(`PawnIO embedded cabinet SHA-256 mismatch: ${cabinetSha256}`);
  }
  const { groups, folderCount, fileCount } = extractPawnIoEmbeddedGroups(cab);
  if (folderCount !== expected.cabinet.folderCount || fileCount !== expected.cabinet.fileCount) {
    throw new Error(`PawnIO embedded cabinet layout is not pinned: ${folderCount} folders, ${fileCount} files.`);
  }
  const catalogSigner = Buffer.from(arm64Expected.catalogSigner);
  const catalogIssuer = Buffer.from(arm64Expected.catalogIssuer);
  const catalogRoot = Buffer.from(arm64Expected.catalogRoot);
  const candidates = groups.filter((group) => group.infInfo.arch === arm64Expected.infArch
    && group.peMachineHex === arm64Expected.driverPeMachine
    && group.catalogBindsDriver
    && group.catalogBindsInf
    && group.cat.data.includes(catalogSigner)
    && group.cat.data.includes(catalogIssuer)
    && group.cat.data.includes(catalogRoot));
  if (candidates.length !== 1) {
    throw new Error(`Expected exactly one WHCP-signed ARM64 PawnIO driver package in the embedded cabinet, found ${candidates.length}.`);
  }
  const group = candidates[0];
  const assertEqual = (label, actual, wanted) => {
    if (actual !== wanted) throw new Error(`PawnIO embedded ARM64 ${label} is not pinned: expected ${wanted}, got ${actual}.`);
  };
  assertEqual("cabinet folder", group.folder, arm64Expected.cabinetFolder);
  assertEqual("driver file name", group.sys.name.toLowerCase(), arm64Expected.driverFile.toLowerCase());
  assertEqual("driver SHA-256", group.sys.sha256, arm64Expected.driverSha256);
  assertEqual("driver PE machine", group.peMachineHex, arm64Expected.driverPeMachine);
  assertEqual("INF file name", group.inf.name.toLowerCase(), arm64Expected.infFile.toLowerCase());
  assertEqual("INF architecture", group.infInfo.arch, arm64Expected.infArch);
  assertEqual("INF SHA-256", group.inf.sha256, arm64Expected.infSha256);
  assertEqual("catalog file name", group.cat.name.toLowerCase(), arm64Expected.catalogFile.toLowerCase());
  assertEqual("catalog SHA-256", group.cat.sha256, arm64Expected.catalogSha256);
  assertEqual("driver version", group.infInfo.driverVersion, arm64Expected.driverVersion);
  assertEqual("driver date", group.infInfo.driverDate, arm64Expected.driverDate);
  assertEqual("catalog file reference", group.infInfo.catalogFile.toLowerCase(), arm64Expected.catalogFile.toLowerCase());
  for (const [label, needle] of [
    ["publisher signer", arm64Expected.driverPublisher],
    ["publisher issuer", arm64Expected.driverPublisherIssuer],
    ["nested WHCP signer", arm64Expected.driverNestedSignature],
    ["nested signature OID", "1.3.6.1.4.1.311.2.4.1"],
  ]) {
    const present = label === "nested signature OID"
      ? group.sys.data.includes(NESTED_SIGNATURE_OID_DER)
      : group.sys.data.includes(Buffer.from(needle));
    if (!present) throw new Error(`PawnIO embedded ARM64 driver is missing the pinned ${label} (${needle}).`);
  }
  return {
    resourcePath,
    compressedSha256,
    cabinetSha256,
    folderCount,
    fileCount,
    arm64: {
      variant: arm64Expected.variant,
      cabinetFolder: group.folder,
      driverFile: group.sys.name,
      driverSha256: group.sys.sha256,
      driverPeMachine: group.peMachineHex,
      driverVersion: group.infInfo.driverVersion,
      driverDate: group.infInfo.driverDate,
      driverPublisher: arm64Expected.driverPublisher,
      driverPublisherIssuer: arm64Expected.driverPublisherIssuer,
      driverNestedSignature: arm64Expected.driverNestedSignature,
      infFile: group.inf.name,
      infArch: group.infInfo.arch,
      infSha256: group.inf.sha256,
      catalogFile: group.cat.name,
      catalogSha256: group.cat.sha256,
      catalogSigner: arm64Expected.catalogSigner,
      catalogIssuer: arm64Expected.catalogIssuer,
      catalogRoot: arm64Expected.catalogRoot,
      catalogBindsDriver: true,
      catalogBindsInf: true,
    },
  };
}

export function verifyPawnIoSourceMetadata(metadata, expected = PAWNIO_PIN) {
  if (metadata?.source !== expected.source || metadata?.sha256 !== expected.sha256) {
    throw new Error("PawnIO source metadata is not pinned to the expected official release.");
  }
  const architectures = metadata?.architectures;
  if (!Array.isArray(architectures)
    || architectures.length !== expected.architectures.length
    || !expected.architectures.every((arch, index) => architectures[index] === arch)) {
    throw new Error("PawnIO source metadata must pin the x64 asset and embedded ARM64 driver architectures.");
  }
  const cabinet = metadata?.embedded?.cabinet;
  if (!cabinet || typeof cabinet !== "object") {
    throw new Error("PawnIO source metadata is missing the embedded cabinet pin.");
  }
  for (const key of Object.keys(expected.embedded.cabinet)) {
    if (cabinet[key] !== expected.embedded.cabinet[key]) {
      throw new Error(`PawnIO embedded cabinet metadata is not pinned (${key}).`);
    }
  }
  const arm64 = metadata?.embedded?.arm64;
  if (!arm64 || typeof arm64 !== "object") {
    throw new Error("PawnIO source metadata is missing the embedded ARM64 driver pin.");
  }
  for (const key of Object.keys(expected.embedded.arm64)) {
    if (arm64[key] !== expected.embedded.arm64[key]) {
      throw new Error(`PawnIO embedded ARM64 metadata is not pinned (${key}).`);
    }
  }
  return true;
}

export function verifyPawnIoSidecar(sidecarText, expected = PAWNIO_PIN) {
  const sidecarHash = String(sidecarText).match(/^([a-f0-9]{64})\s+.*PawnIO_setup\.exe\s*$/imu)?.[1];
  if (!sidecarHash) throw new Error("PawnIO SHA-256 sidecar is missing or malformed.");
  if (sidecarHash !== expected.sha256) throw new Error("PawnIO SHA-256 sidecar is not pinned to the expected source hash.");
  return sidecarHash;
}

export function verifyPawnIoInstaller(installerBuffer, { binaryPath = DEFAULT_PAWNIO_BINARY } = {}) {
  const digest = sha256Hex(installerBuffer);
  if (digest !== PAWNIO_PIN.sha256) {
    throw new Error(`PawnIO SHA-256 mismatch for ${binaryPath}: ${digest}`);
  }
  const embedded = verifyEmbeddedArm64PawnIo(installerBuffer);
  return { digest, embedded };
}

function isWindowsHardwarePath(relativePath) {
  return relativePath.split("/").some((segment) => segment.toLowerCase() === WINDOWS_HARDWARE_SEGMENT);
}

/**
 * Returns sorted bundle-relative paths of x64-only hardware assets under an
 * ARM64 payload root. The whole `windows-hardware` tree is forbidden on ARM64
 * (PawnIO setup, LibreHardwareMonitor DLL and its companion files); the two
 * explicitly pinned kernel-sensor filenames are always reported by path.
 */
export function findForbiddenArm64HardwareAssets(bundleRoot) {
  if (typeof bundleRoot !== "string" || bundleRoot.trim() === "") {
    throw new Error("Windows ARM64 bundle root is required.");
  }
  const resolvedRoot = path.resolve(bundleRoot);
  const rootStat = statSync(resolvedRoot, { throwIfNoEntry: false });
  if (!rootStat) throw new Error(`Windows ARM64 bundle root not found: ${resolvedRoot}`);
  if (!rootStat.isDirectory()) throw new Error(`Windows ARM64 bundle root is not a directory: ${resolvedRoot}`);
  if (readdirSync(resolvedRoot).length === 0) throw new Error(`Windows ARM64 bundle root is empty: ${resolvedRoot}`);
  const forbiddenFiles = [];
  const hardwareDirectories = [];
  let fileCount = 0;
  const walk = (directory, relativeDirectory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === WINDOWS_HARDWARE_SEGMENT) hardwareDirectories.push(relative);
        walk(absolute, relative);
        continue;
      }
      fileCount += 1;
      if (isWindowsHardwarePath(relative)) forbiddenFiles.push(relative);
    }
  };
  walk(resolvedRoot, "");
  if (forbiddenFiles.length > 0) return [...new Set(forbiddenFiles)].sort();
  if (hardwareDirectories.length > 0) return hardwareDirectories.map((relative) => `${relative}/`).sort();
  if (fileCount === 0) throw new Error(`Windows ARM64 bundle root is empty: ${resolvedRoot}`);
  return [];
}

export function verifyArm64Bundle(bundleRoot) {
  const resolvedRoot = path.resolve(bundleRoot);
  const forbidden = findForbiddenArm64HardwareAssets(bundleRoot);
  if (forbidden.length > 0) {
    throw new Error(`Windows ARM64 payload must not contain x64-only kernel sensor assets: ${forbidden.join(", ")}`);
  }
  return { root: resolvedRoot, forbidden: [] };
}

export function parseCliArgs(argv) {
  let arch = "x64";
  let archSpecified = false;
  let target;
  let endOfOptions = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && (arg === "--arch" || arg.startsWith("--arch="))) {
      if (archSpecified) throw new Error("Duplicate --arch option.");
      archSpecified = true;
      let value;
      if (arg === "--arch") {
        value = argv[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new Error("Missing value for --arch (expected x64 or arm64).");
        }
        index += 1;
      } else {
        value = arg.slice("--arch=".length);
      }
      const normalized = String(value).trim().toLowerCase();
      if (normalized !== "x64" && normalized !== "arm64") {
        throw new Error(`Unsupported architecture: ${normalized || "(empty)"} (expected x64 or arm64).`);
      }
      arch = normalized;
      continue;
    }
    if (!endOfOptions && arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    if (target !== undefined) throw new Error(`Unexpected extra argument: ${arg}`);
    if (String(arg).trim() === "") throw new Error("Target path must not be empty.");
    target = arg;
  }
  if (arch === "arm64" && target === undefined) {
    throw new Error("--arch arm64 requires a bundle root directory, for example: --arch arm64 release/desktop-agent");
  }
  return { arch, target };
}

function verifyX64Installer(targetPath) {
  const metadata = JSON.parse(readFileSync(PAWNIO_SOURCE_METADATA_PATH, "utf8"));
  verifyPawnIoSourceMetadata(metadata);
  verifyPawnIoSidecar(readFileSync(PAWNIO_SHA256_SIDECAR_PATH, "utf8"));
  const binaryPath = path.resolve(targetPath ?? DEFAULT_PAWNIO_BINARY);
  let binary;
  try {
    binary = readFileSync(binaryPath);
  } catch (error) {
    throw new Error(`Failed to read PawnIO installer ${binaryPath}: ${errorMessage(error)}`);
  }
  const result = verifyPawnIoInstaller(binary, { binaryPath });
  return { binaryPath, digest: result.digest, embedded: result.embedded };
}

export function runCli(argv = process.argv.slice(2)) {
  try {
    const { arch, target } = parseCliArgs(argv);
    if (arch === "arm64") {
      const result = verifyArm64Bundle(target);
      console.log(`Windows ARM64 hardware assets verified: no x64-only kernel sensor assets under ${result.root}`);
      return 0;
    }
    const result = verifyX64Installer(target);
    console.log(`PawnIO integrity verified: ${result.digest}`);
    console.log(
      `PawnIO embedded ARM64 driver verified: ${result.embedded.arm64.driverSha256} `
      + `(${result.embedded.arm64.driverPeMachine}, ${result.embedded.arm64.infArch}, `
      + `${result.embedded.arm64.catalogSigner}, catalog ${result.embedded.arm64.catalogSha256})`,
    );
    return 0;
  } catch (error) {
    console.error(`[verify-windows-hardware-integrity] ${errorMessage(error)}`);
    if (/^(Unsupported architecture|Missing value for --arch|Unknown option|Duplicate --arch|Unexpected extra argument|Target path must not be empty|--arch arm64 requires)/u.test(errorMessage(error))) {
      console.error(USAGE);
    }
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  process.exitCode = runCli();
}

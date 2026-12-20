import type { UpdatePlatform } from "@dsc/shared";

/**
 * Normalize the architecture spellings sent to `/api/updates`; unknown values
 * are rejected instead of guessed. Node/Electron report `x64` or `arm64`, Go
 * agents report `amd64` or `arm64`; `aarch64` is not emitted by any client and
 * is intentionally not mapped so it cannot be mistaken for a supported asset.
 */
function normalizeArch(arch: string | undefined): "x64" | "arm64" | null {
  if (arch === "x64" || arch === "amd64") return "x64";
  if (arch === "arm64") return "arm64";
  return null;
}

/**
 * Exact delivery-unit names; never fall back to another architecture.
 *
 * Windows installers are arch-suffixed (`-x64` / `-arm64`) and require an
 * explicit architecture. Legacy callers can still omit `arch` (`input.arch` is
 * optional in `getUpdateInfo`), but guessing x64 for them could hand an ARM64
 * client a binary it cannot run, so a missing or unknown arch returns `null`
 * (`asset_not_found`) instead of the historical un-suffixed name.
 *
 * Linux ships a single x64 `.deb`: callers that omit `arch` keep the legacy
 * behavior, while an explicit non-x64 architecture is refused rather than
 * cross-delivered. macOS already required an explicit `x64`/`arm64`.
 */
export function assetNameFor(platform: UpdatePlatform, version: string, arch?: string) {
  switch (platform) {
    case "windows-gui": {
      const architecture = normalizeArch(arch);
      return architecture ? `DeviceStateConsole-Windows-Setup-v${version}-${architecture}.exe` : null;
    }
    case "linux-gui":
      return arch && normalizeArch(arch) !== "x64" ? null : `DeviceStateConsole-Linux-Install-v${version}.deb`;
    case "macos-gui": {
      const architecture = normalizeArch(arch);
      return architecture ? `DeviceStateConsole-macOS-${architecture}-Install-v${version}.pkg` : null;
    }
    case "android":
      return `DeviceStateConsole-Android-v${version}.apk`;
    default:
      return null;
  }
}

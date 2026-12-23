"""Prepare ignored inputs before Xcode indexes synchronized folders."""
import json
import os
import plistlib
import re
import shutil
import struct
from pathlib import Path

IOS = Path(__file__).resolve().parents[1]
ROOT = IOS.parent
CONFIG = IOS / "Config"
CATALOG = IOS / "DeviceStateConsole/Assets.xcassets"


# sRGB pairs in light/dark order. Keep in sync with Android OneUiColor.kt.
COLORS = {
    "AccentColor": ("1B76FD", "4D9BF7"),
    "LaunchBackground": ("F2F3F6", "000000"),
    "BrandAccent": ("1B76FD", "4D9BF7"),
    "AccentPressed": ("1560D4", "74B4FA"),
    "AccentSoft": ("E6F0FE", "17304C"),
    "AccentSoftContent": ("1258B8", "A9CDFB"),
    "AccentOutline": ("A9CBF7", "2F5788"),
    "FocusRing": ("1B76FD", "74B4FA"),
    "Canvas": ("F2F3F6", "000000"),
    "GroupSurface": ("FFFFFF", "1B1C1F"),
    "Raised": ("FFFFFF", "24262B"),
    "Sunken": ("EBEDF1", "131417"),
    "Hairline": ("E4E6EA", "2C2E33"),
    "Outline": ("D3D7DD", "3B3E45"),
    "TextPrimary": ("191B1F", "EDEFF2"),
    "TextSecondary": ("5B6069", "A7ACB5"),
    "TextTertiary": ("626772", "979DA7"),
    "TextDisabled": ("A6ACB5", "5C626B"),
    "TextOnAccent": ("FFFFFF", "191B1F"),
    "ActionFill": ("1560D4", "4D9BF7"),
    "ActionLabel": ("FFFFFF", "191B1F"),
    "Online": ("1AA35A", "37D07A"),
    "OnlineSoft": ("E3F6EA", "11311F"),
    "OnlineContent": ("0E7239", "7EE3AA"),
    "Offline": ("838993", "868C96"),
    "OfflineSoft": ("EBEDF1", "232529"),
    "OfflineContent": ("5B6069", "B0B5BD"),
    "Warning": ("C87100", "F0A73C"),
    "WarningSoft": ("FBEEDC", "362712"),
    "WarningContent": ("8C4E00", "F8CB82"),
    "Critical": ("D93B3B", "F56B66"),
    "CriticalSoft": ("FBE7E6", "3A1E1F"),
    "CriticalContent": ("A62A28", "FBB2AE"),
    "ChartGrid": ("E4E6EA", "2C2E33"),
    "ChartTrack": ("F2F3F6", "17181B"),
    "ChartCrosshair": ("5B6069", "A7ACB5"),
    "Series0": ("1B76FD", "4D9BF7"),
    "Series1": ("7B4DDB", "A98BF5"),
    "Series2": ("0FA3A3", "35C8C8"),
    "Series3": ("C87100", "F0A73C"),
    "Series4": ("D93B3B", "F56B66"),
    "Series5": ("1AA35A", "37D07A"),
}


def variant(rgb, dark):
    components = {name: "0x" + rgb[offset:offset + 2]
                  for name, offset in zip(("red", "green", "blue"), (0, 2, 4))}
    components["alpha"] = "1.000"
    entry = {"idiom": "universal", "color": {"color-space": "srgb", "components": components}}
    if dark:
        entry["appearances"] = [{"appearance": "luminosity", "value": "dark"}]
    return entry


def asset(directory, **contents):
    directory.mkdir(parents=True, exist_ok=True)
    contents["info"] = {"author": "xcode", "version": 1}
    (directory / "Contents.json").write_text(json.dumps(contents, indent=2) + "\n")


def prepare():
    version = (ROOT / "VERSION").read_text().strip()
    build = os.environ.get("GITHUB_RUN_NUMBER", "1")
    if not re.fullmatch(r"\d+\.\d+\.\d+", version) or not re.fullmatch(r"[1-9]\d*", build):
        raise ValueError("Expected a semantic VERSION and a positive build number")
    (CONFIG / "Version.xcconfig").write_text(
        f"MARKETING_VERSION = {version}\nCURRENT_PROJECT_VERSION = {build}\n"
    )

    app = plistlib.loads((CONFIG / "App.plist").read_bytes())
    fallback = dict(app)
    del fallback["GuanlanAppGroup"]
    (CONFIG / "AppOnly.plist").write_bytes(plistlib.dumps(fallback))
    # Simulator-only. The client also requires an explicitly enabled loopback
    # test endpoint. Device and Release builds keep Apple's normal HTTPS policy.
    simulator = dict(app, NSAppTransportSecurity={"NSAllowsLocalNetworking": True})
    (CONFIG / "Simulator.plist").write_bytes(plistlib.dumps(simulator))

    icon = ROOT / "apps/web/branding/icon.png"
    header = icon.read_bytes()[:26]
    if (header[:8] != b"\x89PNG\r\n\x1a\n"
            or struct.unpack(">IIBB", header[16:26]) != (1024, 1024, 8, 2)):
        raise ValueError("Expected a 1024×1024 RGB branding PNG")
    asset(CATALOG)
    asset(CATALOG / "AppIcon.appiconset", images=[
        {"filename": "icon.png", "idiom": "universal", "platform": "ios", "size": "1024x1024"}
    ])
    shutil.copyfile(icon, CATALOG / "AppIcon.appiconset/icon.png")
    for name, (light, dark) in COLORS.items():
        asset(CATALOG / f"{name}.colorset", colors=[variant(light, False), variant(dark, True)])


if __name__ == "__main__":
    prepare()

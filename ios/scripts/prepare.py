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
    asset(CATALOG / "LaunchBackground.colorset", colors=[
        {"idiom": "universal", "color": {"platform": "ios", "reference": "systemGroupedBackgroundColor"}}
    ])


if __name__ == "__main__":
    prepare()

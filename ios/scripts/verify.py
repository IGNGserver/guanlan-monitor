"""Check the source project anywhere, and processed archive contents on macOS."""
import hashlib
import json
import os
import plistlib
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import ZipFile

from prepare import CATALOG, COLORS

IOS = Path(__file__).resolve().parents[1]
CONFIG = IOS / "Config"
PROJECT = IOS / "DeviceStateConsole.xcodeproj"
VERSION = (IOS.parent / "VERSION").read_text().strip()
CHANNEL = os.environ.get("DSC_RELEASE_CHANNEL", "test")
BUILD = os.environ.get("GITHUB_RUN_NUMBER", "1")
FULL, FALLBACK, EXTENSION = "DeviceStateConsole", "GuanlanAppOnly", "GuanlanWidgets"
POINT = "com.apple.widgetkit-extension"


def require(condition, message):
    if not condition:
        raise SystemExit("iOS verification failed — " + message)


def plist(path):
    return plistlib.loads(path.read_bytes())


def verify_project():
    config = (CONFIG / "Project.xcconfig").read_text()
    versions = (CONFIG / "Version.xcconfig").read_text()
    require(f"MARKETING_VERSION = {VERSION}\nCURRENT_PROJECT_VERSION = {BUILD}\n" == versions,
            "run python3 ios/scripts/prepare.py after updating VERSION")
    project = (PROJECT / "project.pbxproj").read_text()
    setting = "ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME"
    blocks = re.findall(r"buildSettings = \{(.*?)\n\s*\};", project, re.S)
    hosts = [block for block in blocks if "ASSETCATALOG_COMPILER_APPICON_NAME" in block]
    require(setting not in config and project.count(setting) == len(hosts) == 4 and
            all(f"{setting} = AccentColor;" in block for block in hosts), "accent in both app targets only")
    require(COLORS["AccentColor"] == COLORS["BrandAccent"] == ("1B76FD", "4D9BF7"), "brand default")
    for name, expected in COLORS.items():
        entries = json.loads((CATALOG / f"{name}.colorset/Contents.json").read_text())["colors"]
        require(len(entries) == 2, name)
        for index, entry in enumerate(entries):
            appearance = [{"appearance": "luminosity", "value": "dark"}] if index else []
            color = entry["color"]
            components = color["components"]
            rgb = "".join(f"{int(components[c], 16):02X}" for c in ("red", "green", "blue"))
            require(entry.get("appearances", []) == appearance and color["color-space"] == "srgb"
                    and float(components["alpha"]) == 1 and rgb == expected[index], name)
    for key in ["IPHONEOS_DEPLOYMENT_TARGET = 17.0", "TARGETED_DEVICE_FAMILY = 1,2",
                "SWIFT_VERSION = 6.0", "SWIFT_STRICT_CONCURRENCY = complete", "CODE_SIGN_STYLE = Automatic"]:
        require(key in config, key)
    for key in ["CODE_SIGNING_ALLOWED", "CODE_SIGNING_REQUIRED"]:
        require(key not in config + project, "development signing must be enabled")

    targets = dict(re.findall(r"/\* (\w+) \*/ = \{\s+isa = PBXNativeTarget;(.+?)\n\t\t\};", project, re.S))
    require(set(targets) == {FULL, FALLBACK, EXTENSION, "GuanlanTests", "GuanlanUITests"}, "unexpected targets")
    for target in (FULL, FALLBACK):
        scheme = ET.parse(PROJECT / "xcshareddata/xcschemes" / f"{target}.xcscheme")
        build = scheme.find("BuildAction/BuildActionEntries/BuildActionEntry/BuildableReference")
        require(build.get("BlueprintName") == target, f"incorrect build scheme {target}")
        if target == FULL:
            require(scheme.find("TestAction/TestPlans/TestPlanReference").get("reference") ==
                    "container:Config/Guanlan.xctestplan", "missing test plan")
        require("DeviceStateConsole" in targets[target] and "GuanlanWidgetShared" in targets[target],
                "host source membership")
    require("Embed App Extensions" in targets[FULL] and "Embed App Extensions" not in targets[FALLBACK],
            "incorrect extension embedding")
    require("DeviceStateConsole" not in targets[EXTENSION] and "GuanlanWidgetShared" in targets[EXTENSION],
            "extension must not compile the host")
    require(project.count("CODE_SIGN_ENTITLEMENTS = Config/Shared.entitlements;") == 4 and
            project.count("APPLICATION_EXTENSION_API_ONLY = YES;") == 2 and
            project.count("SKIP_INSTALL = YES;") == 2, "unexpected extension or signing configuration")
    require(project.count("APP_ONLY") == 2 and project.count("INFOPLIST_FILE = Config/AppOnly.plist;") == 2,
            "app-only target configuration")
    plan = json.loads((CONFIG / "Guanlan.xctestplan").read_text())
    require({item["target"]["name"] for item in plan["testTargets"] if not item.get("skippedTests")} ==
            {"GuanlanTests", "GuanlanUITests"}, "both test bundles must run")
    for folder in ("GuanlanWidgetShared", "GuanlanWidgets"):
        for path in (IOS / folder).rglob("*.swift"):
            require(not re.search(r"\b(?:HubClient|URLSession|HTTPCookieStorage|SecItem\w+|DeviceSummary)\b",
                                  path.read_text()), f"host-only dependency in {path.name}")
    app = plist(CONFIG / "App.plist")
    widget = plist(CONFIG / "Widget.plist")
    group = app["GuanlanAppGroup"]
    require(group == widget["GuanlanAppGroup"] == "$(GUANLAN_GROUP)", "App Group lookup mismatch")
    require(plist(CONFIG / "Shared.entitlements") ==
            {"com.apple.security.application-groups": [group]}, "unexpected entitlements")
    require(widget["NSExtension"]["NSExtensionPointIdentifier"] == POINT, "incorrect extension point")
    require("GuanlanAppGroup" not in plist(CONFIG / "AppOnly.plist"), "app-only group access")
    require("NSAppTransportSecurity" not in app and "NSAppTransportSecurity" not in plist(CONFIG / "AppOnly.plist"),
            "unexpected ATS exception")
    print(f"iOS source checks passed for {VERSION} ({BUILD})")


def verify_archive(app, ipa):
    info = plist(app / "Info.plist")
    bundle = info["CFBundleIdentifier"]
    full = app.stem == FULL
    require(full or app.stem == FALLBACK, "unexpected archive target")
    require(bool(re.fullmatch(r"[\w.-]+", bundle)), "invalid processed bundle ID")
    require(info.get("BGTaskSchedulerPermittedIdentifiers") == [bundle + ".refresh"], "background identifier")
    require(info.get("CFBundleURLTypes", [{}])[0].get("CFBundleURLSchemes") == ["guanlan"], "URL scheme")
    require("UILaunchScreen" in info and not info.get("UIRequiresFullScreen", False), "launch or resizing")
    require("NSAppTransportSecurity" not in info, "ATS override in archive")
    require(set(info["UIDeviceFamily"]) == {1, 2}, "universal app required")
    require(info.get("MinimumOSVersion") == "17.0", "deployment target must remain iOS 17")
    require(info["DTSDKName"].startswith("iphoneos27."), "SDK 27 required")

    def verify_binary(path, identifier):
        metadata = plist(path / "Info.plist")
        require(metadata["CFBundleIdentifier"] == identifier and metadata["CFBundleExecutable"] == path.stem,
                "unexpected identity for " + path.name)
        require(os.access(path / path.stem, os.X_OK), "missing executable " + path.stem)
        require(metadata["CFBundleShortVersionString"] == VERSION and metadata["CFBundleVersion"] == BUILD,
                "incorrect version for " + path.name)
        require(CHANNEL in ("test", "stable") and metadata["DSCReleaseChannel"] == CHANNEL, "incorrect release channel")
        return metadata

    verify_binary(app, bundle)
    plugins = list((app / "PlugIns").glob("*.appex"))
    if full:
        extension = app / "PlugIns" / (EXTENSION + ".appex")
        require(plugins == [extension], "expected exactly one embedded widget")
        widget = verify_binary(extension, bundle + ".widgets")
        require(widget["NSExtension"]["NSExtensionPointIdentifier"] == POINT, "processed extension point")
        group = info.get("GuanlanAppGroup", "")
        require(group.startswith("group.") and "$" not in group and widget["GuanlanAppGroup"] == group,
                "processed App Group mismatch")
        metadata = extension / "Metadata.appintents"
        require(metadata.is_dir() and any(metadata.iterdir()), "missing widget intent metadata")
    else:
        require(not plugins and "GuanlanAppGroup" not in info, "app-only must omit widget and group")

    with ZipFile(ipa) as archive:
        for name in archive.namelist():
            parts = Path(name).parts
            require((name == "Payload/" or name.startswith(f"Payload/{app.name}/"))
                    and ".." not in parts, "unexpected IPA path")
            forbidden = (".mobileprovision", ".xctest", ".entitlements", "Loopback.json",
                         ".p12", ".pem", ".key", ".xcconfig", ".env")
            require(not any(part.endswith(forbidden) for part in parts), "private or test resource")
            if not full:
                require(not any(part.endswith(".appex") for part in parts), "extension in app-only IPA")
        require(f"Payload/{app.name}/{app.stem}" in archive.namelist(), "missing app in IPA")
        if full:
            require(f"Payload/{app.name}/PlugIns/{EXTENSION}.appex/{EXTENSION}" in archive.namelist(),
                    "missing extension in IPA")
    digest = hashlib.sha256(ipa.read_bytes()).hexdigest()
    ipa.with_suffix(".ipa.sha256").write_text(f"{digest}  {ipa.name}\n")
    manifest = dict(version=VERSION, build=BUILD, channel=CHANNEL, widget=full, signed=False,
                    sdk=info["DTSDKName"], sha256=digest, file=ipa.name)
    ipa.with_suffix(".json").write_text(json.dumps(manifest, indent=2) + "\n")
    print("Verified", ipa.name, digest)


if __name__ == "__main__":
    if len(sys.argv) == 1:
        verify_project()
    else:
        verify_archive(Path(sys.argv[1]), Path(sys.argv[2]))

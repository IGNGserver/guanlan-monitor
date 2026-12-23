"""Pick a matching phone/tablet runtime without relying on a fixed device model."""
import json
import re
import sys

pairs = []
for runtime, devices in json.load(sys.stdin)["devices"].items():
    match = re.search(r"\.iOS-(\d+)-(\d+)$", runtime)
    if not match or int(match[1]) < 26:
        continue
    def family(prefix, preferred):
        choices = [d for d in devices if d["isAvailable"] and d["name"].startswith(prefix)]
        return next((d for d in choices if d["name"] == preferred), choices[0] if choices else None)
    phone = family("iPhone", "iPhone 17")
    pad = family("iPad", "iPad Pro 13-inch (M5)")
    if phone and pad:
        pairs.append((tuple(map(int, match.groups())), phone["udid"], pad["udid"]))
if not pairs:
    sys.exit(1)
version, phone, pad = max(pairs)
print("Simulator runtime", ".".join(map(str, version)), file=sys.stderr)
print("IPHONE_UDID=" + phone)
print("IPAD_UDID=" + pad)

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${RUNNER_TEMP:?Set RUNNER_TEMP to a local scratch directory}"
work=$(mktemp -d "$RUNNER_TEMP/guanlan-tests.XXXXXXXX")
unit=ios/GuanlanTests/Loopback.json
ui=ios/GuanlanUITests/Loopback.json
chart=ios/GuanlanTests/ChartFixture.json
fleet=ios/GuanlanTests/FleetFixture.json
test ! -e "$chart" && test ! -e "$fleet" || { echo "Existing test fixture, refusing to overwrite"; exit 1; }
trap 'rm -f "$chart" "$fleet"' EXIT
cp tests/mobile-contracts/fleet.json "$fleet"
cp tests/mobile-contracts/charts.json "$chart"

run_tests() (
  set -euo pipefail
  test ! -e "$unit" && test ! -e "$ui" || { echo "Existing Loopback.json, refusing to overwrite"; exit 1; }
  local label="$1" udid="$2"
  local output="$work/$label"
  mkdir "$output"
  node ios/scripts/test-hub.mjs "$unit" "$output/unit" unit &
  local unit_pid=$!
  node ios/scripts/test-hub.mjs "$ui" "$output/ui" ui &
  local ui_pid=$!
  stop_hubs() {
    kill "$unit_pid" "$ui_pid" 2>/dev/null || true
    wait "$unit_pid" || true
    wait "$ui_pid" || true
  }
  trap stop_hubs EXIT
  # Start both servers before the simulator consumes the runner’s CPU and memory.
  for _ in {1..120}; do
    if [[ -s "$unit" && -s "$ui" ]]; then break; fi
    kill -0 "$unit_pid" "$ui_pid"
    sleep 1
  done
  test -s "$unit" && test -s "$ui" || { echo "Test Hub failed to start"; exit 1; }
  echo "Booting $label simulator"
  xcrun simctl bootstatus "$udid" -b > "$output/boot.log"
  echo "Running $label tests on an isolated simulator"
  # Keep raw xcresults on the ephemeral runner. Never upload the fixture bundles.
  local result=0
  xcodebuild -quiet -project ios/DeviceStateConsole.xcodeproj -scheme DeviceStateConsole \
    -configuration Debug -destination "platform=iOS Simulator,id=$udid" \
    -parallel-testing-enabled NO -derivedDataPath "$work/DerivedData" \
    -resultBundlePath "$output/Tests.xcresult" test 2>&1 |
      python3 -u -c '
import json, sys
secrets = [json.load(open(file))["accessKey"] for file in sys.argv[1:]]
for line in sys.stdin:
    for secret in secrets:
        line = line.replace(secret, "[redacted]")
    print(line, end="")
' "$unit" "$ui" || result=$?
  xcrun xcresulttool get test-results summary --path "$output/Tests.xcresult" |
    python3 -c '
import json, sys
summary = json.load(sys.stdin)
secrets = [json.load(open(file))["accessKey"] for file in sys.argv[1:]]
for failure in summary.get("testFailures", []):
    message = failure.get("failureText", "").splitlines()
    detail = message[0][:400] if message else "No description"
    for secret in secrets:
        detail = detail.replace(secret, "[redacted]")
    print(failure.get("testName"), detail)
print("Tests passed:", summary["passedTests"], "skipped:", summary["skippedTests"])
if summary["skippedTests"] or summary["failedTests"] or not summary["passedTests"]:
    raise SystemExit("Incomplete simulator checks")
' "$unit" "$ui"
  if (( result )); then exit "$result"; fi
  if [[ -n "${GUANLAN_SURFACE_PROOFS:-}" ]]; then
    python3 ios/scripts/export-surfaces.py "$output/Tests.xcresult" "$GUANLAN_SURFACE_PROOFS/$label"
  fi
  test -s "$output/unit" && test -s "$output/ui" || { echo "Incomplete loopback coverage"; exit 1; }
  xcrun simctl shutdown "$udid"
)

run_tests iPhone "$IPHONE_UDID"
run_tests iPad "$IPAD_UDID"

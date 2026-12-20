#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
version=$(tr -d '[:space:]' < VERSION)
scratch="${RUNNER_TEMP:-${BUILD_SCRATCH_ROOT:-$HOME/.build}/guanlan/ios}"
mkdir -p "$scratch" dist-ios

for target in DeviceStateConsole GuanlanAppOnly; do
  work=$(mktemp -d "$scratch/guanlan-archive.XXXXXXXX")
  archive="$work/$target.xcarchive"
  xcodebuild -quiet -project ios/DeviceStateConsole.xcodeproj \
    -scheme "$target" -configuration Release -destination 'generic/platform=iOS' \
    -derivedDataPath "$work/DerivedData" -archivePath "$archive" \
    CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO archive

  mkdir -p "$work/Payload"
  app="$work/Payload/$target.app"
  ditto "$archive/Products/Applications/$target.app" "$app"
  variant=""
  if [[ "$target" == "GuanlanAppOnly" ]]; then variant="-app-only"; fi
  ipa="$PWD/dist-ios/Guanlan-iOS-$version$variant-unsigned.ipa"
  (cd "$work" && ditto -c -k --norsrc --keepParent Payload "$ipa")
  unzip -tq "$ipa"
  python3 ios/scripts/verify.py "$app" "$ipa"
done

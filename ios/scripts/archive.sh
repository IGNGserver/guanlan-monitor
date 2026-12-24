#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
version=$(tr -d '[:space:]' < VERSION)
scratch="${RUNNER_TEMP:-${BUILD_SCRATCH_ROOT:-$HOME/.build}/guanlan/ios}"
mkdir -p "$scratch" dist-ios

export DSC_RELEASE_CHANNEL="${DSC_RELEASE_CHANNEL:-test}"
[[ "$DSC_RELEASE_CHANNEL" == stable || "$DSC_RELEASE_CHANNEL" == test ]] || exit 1
for target in DeviceStateConsole; do
  work=$(mktemp -d "$scratch/guanlan-archive.XXXXXXXX")
  archive="$work/$target.xcarchive"
  xcodebuild -quiet -project ios/DeviceStateConsole.xcodeproj \
    -scheme "$target" -configuration Release -destination 'generic/platform=iOS' \
    -derivedDataPath "$work/DerivedData" -archivePath "$archive" \
    CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO DSC_RELEASE_CHANNEL="$DSC_RELEASE_CHANNEL" archive

  mkdir -p "$work/Payload"
  app="$work/Payload/$target.app"
  ditto "$archive/Products/Applications/$target.app" "$app"
  variant=""
  ipa="$PWD/dist-ios/guanlan-ios-v$version$variant.ipa"
  (cd "$work" && ditto -c -k --norsrc --keepParent Payload "$ipa")
  unzip -tq "$ipa"
  python3 ios/scripts/verify.py "$app" "$ipa"
done

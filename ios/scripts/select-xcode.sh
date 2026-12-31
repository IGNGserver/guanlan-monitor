#!/usr/bin/env bash
# Select a device SDK without changing the system-wide xcode-select setting.
set -euo pipefail
if [[ "${RUNNER_ENVIRONMENT:-}" == self-hosted ]]; then
  export DEVELOPER_DIR=/Applications/Xcode-26.6-iOS27.app/Contents/Developer
  export TOOLCHAINS=org.swift.644202612011a
  echo "TOOLCHAINS=$TOOLCHAINS" >> "$GITHUB_ENV"
  xcrun --no-cache swiftc --version | grep 'Swift version 6.4'
else
  for app in /Applications/Xcode_27.2.app /Applications/Xcode_27*.app /Applications/Xcode.app; do
    [[ -d "$app" ]] || continue
    export DEVELOPER_DIR="$app/Contents/Developer"
    if [[ "$(xcrun --sdk iphoneos --show-sdk-version)" == 27.* ]]; then break; fi
  done
fi
xcodebuild -version
if [[ "${RUNNER_ENVIRONMENT:-}" == self-hosted ]]; then sdk=$(xcrun --sdk iphoneos27.0 --show-sdk-version); else sdk=$(xcrun --sdk iphoneos --show-sdk-version); fi
echo "iPhoneOS SDK $sdk"
[[ "$sdk" == 27.* ]] || { echo "An iOS 27 device SDK is required"; exit 1; }
echo "DEVELOPER_DIR=$DEVELOPER_DIR" >> "$GITHUB_ENV"

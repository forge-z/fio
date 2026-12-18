#!/bin/bash
set -euo pipefail

root="$(dirname "$(realpath "$0")")"
swift build --package-path "$root" --configuration release
bin="$(swift build --package-path "$root" --configuration release --show-bin-path)"
bundle="$root/.build/Fio Deck.app"
mkdir -p "$bundle/Contents/MacOS"
install -m 644 "$root/Info.plist" "$bundle/Contents/Info.plist"
install -m 755 "$bin/FioDeck" "$bundle/Contents/MacOS/FioDeck"
codesign --force --sign - "$bundle"
printf '%s\n' "$bundle"

#!/usr/bin/env bash
set -euo pipefail
version=$1
export TM_NAS_UPDATE_CHANNEL=$2 TM_OTA_PUBLIC_KEY=$3
export TM_NAS_PUBLIC_PROFILE="$(cat profile.json)"
unset TM_TEST_BUILD_LABEL TM_INCLUDE_OFFICE_PROTOTYPE
export CARGO_TARGET_DIR="$PWD/target" CARGO_NET_OFFLINE=true
npm --prefix apps/desktop ci --offline --no-audit --no-fund
(cd apps/desktop && npm run tauri -- build --bundles deb -- --locked)
file="TeamManager_${version}_amd64.deb"
install -m 0644 "$CARGO_TARGET_DIR/release/bundle/deb/$file" "$file"
test "$(dpkg-deb -f "$file" Package)" = team-manager
test "$(dpkg-deb -f "$file" Version)" = "$version"
test "$(dpkg-deb -f "$file" Architecture)" = amd64
sha256sum "$file" > "$file.sha256"

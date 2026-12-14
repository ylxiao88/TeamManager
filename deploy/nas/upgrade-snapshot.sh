#!/bin/sh
# Run as the only service initializer, before the HTTPS process owns /backups.
set -eu
umask 077
cd /
test -s backups/.workspace-sync/state.json
test -s original/config/tls.key
test -s original/config/tls.crt
test -s original/config/accounts/teamreader.sha256
echo "cc8f44b5091b3449d57a7ea55b8dab6cfb776c03b5f8b050226ca91f127cd0d7  original/config/ca.crt" | sha256sum -c -
test -f rollback/verified && test -s rollback/initial.tar || exit 1
test -f safety/verified && test -s safety/workspace.json || exit 1
(cd rollback && sha256sum -c SHA256SUMS)
(cd safety && sha256sum -c SHA256SUMS)
echo "Historical recovery points 043 and 044 verified"

verify_point() (
    cd "$1"
    test -s data.tar
    test -s restore.yaml
    test -s SHA256SUMS
    test -f verified
    sha256sum -c SHA256SUMS
)

case "$TM_UPGRADE_ID" in
    ''|*[!a-zA-Z0-9_-]*) exit 1 ;;
esac
point="/history/$TM_UPGRADE_ID"
if [ "$TM_UPGRADE_ID" != prepare-044 ]; then
    verify_point /history/prepare-044
fi
if [ ! -e "$point" ]; then
    # An unclean power loss must not allocate a new archive on each restart.
    draft="/history/.pending-$TM_UPGRADE_ID"
    discard_draft() {
        test -d "$draft" || return 0
        test ! -L "$draft"
        if [ -f "$draft/.scratch" ]; then
            rm -rf "$draft/check"
            rm -f "$draft/data.tar" "$draft/restore.yaml" "$draft/SHA256SUMS" "$draft/verified"
            sync
            rm -f "$draft/.scratch"
        fi
        rmdir "$draft"
    }
    # Only the single stopped-service upgrade owns this unpublished scratch path.
    discard_draft
    mkdir "$draft"
    trap discard_draft EXIT
    touch "$draft/.scratch"
    sync
    cp /run/teammanager/restore.yaml "$draft/restore.yaml"
    set -- backups original updates opt/teammanager/tm-live-043.tgz opt/device.tgz
    tar -cf "$draft/data.tar" "$@"
    mkdir "$draft/check"
    tar -xf "$draft/data.tar" -C "$draft/check"
    for path in "$@"; do
        diff -qr "$path" "$draft/check/$path" >/dev/null
    done
    cmp backups/.workspace-sync/state.json "$draft/check/backups/.workspace-sync/state.json"
    rm -rf "$draft/check"
    (cd "$draft" && sha256sum data.tar restore.yaml > SHA256SUMS)
    sync
    touch "$draft/verified"
    verify_point "$draft"
    mv -nT "$draft" "$point"
    test ! -e "$draft"
    trap - EXIT
    sync
    echo "Cold archive extracted and compared: $TM_UPGRADE_ID"
fi
verify_point "$point"
echo "Recovery point verified: $TM_UPGRADE_ID"

#!/bin/sh
# Same release executable and mounted backup filesystem. No public test account.
set -eu
umask 077
cd /run/teammanager
case "$TM_UPGRADE_ID" in
    ''|*[!a-zA-Z0-9_-]*) exit 1 ;;
esac
test ! -e /history/"$TM_UPGRADE_ID"/probe-ok || exit 0
test -s fixture.sqlite3
echo "b473e3bb35f6b2deadcf4b31996c41c07ab42b39539dadcf669fae6a97562040  fixture.sqlite3" | sha256sum -c -
root="/backups/.upgrade-probe-$TM_UPGRADE_ID"
discard_probe() {
    test -d "$root" || return 0
    test ! -L "$root"
    if [ -f "$root/.scratch" ]; then
        rm -rf "$root/verification"
        rm -f "$root/.service-lock" "$root"/.upload-*
        sync
        rm -f "$root/.scratch"
    fi
    rmdir "$root"
}
discard_probe
mkdir "$root"
touch "$root/.scratch"
sync
pid=
cleanup() {
    if [ -n "$pid" ]; then
        kill "$pid" 2>/dev/null || true
        wait "$pid" || true
    fi
    discard_probe
    rm -rf probe
    rm -f probe.password
}
trap cleanup EXIT
device=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
mkdir -p probe/accounts
cp /original/config/tls.crt /original/config/tls.key probe/
./nas-service new-account --secrets probe --account verification --local-only --devices "$device" --password-file /run/teammanager/probe.password
unset TM_SYNC_ADMIN TM_SYNC_ACCOUNTS TM_DEVICE_AUTH
url=https://127.0.0.1:19866
./nas-service serve --listen 127.0.0.1:19866 --secrets probe --backups "$root" &
pid=$!
for delay in 1 1 1 1 1; do
    if ./nas-service probe --url "$url/healthz" --certificate probe/tls.crt; then break; fi
    sleep "$delay"
done
./nas-service smoke --url "$url" --ca-file /original/config/ca.crt \
    --account verification --password-file /run/teammanager/probe.password \
    --snapshot fixture.sqlite3 --backup-root "$root" --device "$device" --update-file /updates/release.tmupdate
kill "$pid"
wait "$pid" || true
pid=
cmp fixture.sqlite3 "$root/verification/$device/b473e3bb35f6b2deadcf4b31996c41c07ab42b39539dadcf669fae6a97562040.sqlite3"
cleanup
trap - EXIT
touch /history/"$TM_UPGRADE_ID"/probe-ok
echo "Backup roundtrip on persistent storage passed"

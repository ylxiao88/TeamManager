#!/bin/sh
set -eu
umask 077

cd /run/teammanager
chmod 0500 nas-service

if [ -e /acceptance/revoked ]; then
    printf '%s\n' 'Backup and update verification account revoked.'
    exit 0
fi
if [ -e /acceptance/revoke-requested ]; then
    printf '%s\n' 'Verification credential cleanup is pending; resume provisioning and restart the HTTPS service.' >&2
    exit 1
fi

sha256sum -c SHA256SUMS
expected=$(sha256sum fixture.sqlite3 | cut -d ' ' -f 1)
device=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
url=https://127.0.0.1:18766

set -- --snapshot fixture.sqlite3 --device "$device" --backup-root /backups
if [ -f /acceptance/passed-once ]; then
    set -- "$@" --require-existing
fi

./nas-service smoke --url "$url" --ca-file /acceptance/ca.crt \
    --account verification --password-file /acceptance/verification.password \
    --update-file updates/release.tmupdate --platform windows "$@"

./nas-service smoke --url "$url" --ca-file /acceptance/ca.crt \
    --account verification --password-file /acceptance/verification.password \
    --update-file updates/linux-x86_64/release.tmupdate --platform linux-x86_64

cp "/backups/verification/$device/$expected.sqlite3" restored.sqlite3
cmp -s fixture.sqlite3 restored.sqlite3
printf '%s  %s\n' "$expected" restored.sqlite3 | sha256sum -c -
printf '%s\n' 'Restored SQLite copy matches the integrity-checked fixture with its synthetic row.'
touch /acceptance/passed-once

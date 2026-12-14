#!/bin/sh
set -eu
umask 077

cd /run/teammanager
chmod 0500 nas-service

secrets=/provision/secrets
private=/provision/private
published=/provision/updates
config="$secrets/config"
verification=/acceptance
device=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
verification_digest="$config/accounts/verification.sha256"
verification_password="$verification/verification.password"
verification_prepared="$verification/prepared"

chmod 0700 "$secrets" "$private" "$verification"

clean_verification_drafts() {
    for old_draft in "$verification"/draft.* "$verification_prepared"; do
        if [ -d "$old_draft" ]; then
            rm -f "$old_draft/verification.password" "$old_draft/secrets/accounts/verification.sha256"
            if [ -d "$old_draft/secrets/accounts" ]; then rmdir "$old_draft/secrets/accounts"; fi
            if [ -d "$old_draft/secrets" ]; then rmdir "$old_draft/secrets"; fi
            rmdir "$old_draft"
        fi
    done
}

finish_revocation() {
    rm -f "$verification_digest" "$verification_password"
    clean_verification_drafts
    test ! -e "$verification_digest"
    test ! -e "$verification_password"
    sync
    touch "$verification/revoked"
    sync
    rm -f "$verification/revoke-requested"
}

if [ "${1:-}" = revoke-verification ]; then
    test -f "$verification/passed-once"
    touch "$verification/revoke-requested"
    sync
    finish_revocation
    printf '%s\n' 'Verification account files removed. Restart the HTTPS service to revoke loaded credentials.'
    exit 0
fi

sha256sum -c SHA256SUMS

publish_once() {
    source_file=$1
    destination_file=$2
    permissions=$3
    if [ -e "$destination_file" ]; then
        cmp -s "$source_file" "$destination_file"
        return
    fi
    staged_file=$(mktemp "$destination_file.tmp.XXXXXX")
    cp "$source_file" "$staged_file"
    chmod "$permissions" "$staged_file"
    if ! ln "$staged_file" "$destination_file"; then
        cmp -s "$source_file" "$destination_file" || {
            rm -f "$staged_file"
            return 1
        }
    fi
    rm -f "$staged_file"
}

reader_ready() {
    test -s "$1/config/tls.key" && test -s "$1/config/tls.crt" &&
        test -s "$1/config/ca.crt" && test -s "$1/config/accounts/teamreader.sha256" &&
        test -s "$1/teamreader.password"
}

clean_reader_draft() {
    reader_draft=$1
    rm -f "$reader_draft/teamreader.password" "$reader_draft/config/tls.key" \
        "$reader_draft/config/tls.crt" "$reader_draft/config/ca.crt" \
        "$reader_draft/config/accounts/teamreader.sha256"
    if [ -d "$reader_draft/config/accounts" ]; then rmdir "$reader_draft/config/accounts"; fi
    if [ -d "$reader_draft/config" ]; then rmdir "$reader_draft/config"; fi
}

bootstrap="$secrets/bootstrap"
if [ ! -d "$config" ]; then
    mkdir -p "$bootstrap"
    prepared="$bootstrap/prepared"
    if reader_ready "$bootstrap"; then
        prepared="$bootstrap"
    elif [ ! -d "$prepared" ]; then
        test ! -e "$private/teamreader.password" && test ! -e "$private/ca.crt" || {
            printf '%s\n' 'Reader export already exists without a complete credential bootstrap; inspect private startup files.' >&2
            exit 1
        }
        draft=$(mktemp -d "$bootstrap/draft.XXXXXX")
        ./nas-service init --secrets "$draft/config" \
            --host "${TM_NAS_CERT_HOSTS:-localhost,127.0.0.1,::1}" \
            --account teamreader --password-file "$draft/teamreader.password"
        mv -nT "$draft" "$prepared"
        sync
    fi
    reader_ready "$prepared"
    publish_once "$prepared/teamreader.password" "$private/teamreader.password" 0600
    publish_once "$prepared/config/ca.crt" "$private/ca.crt" 0644
    sync
    mv -nT "$prepared/config" "$config"
    sync
fi
if [ -d "$bootstrap" ]; then
    for old_draft in "$bootstrap"/draft.* "$bootstrap/prepared"; do
        if [ -d "$old_draft" ]; then
            clean_reader_draft "$old_draft"
            rmdir "$old_draft"
        fi
    done
    clean_reader_draft "$bootstrap"
    rmdir "$bootstrap"
fi

mkdir -p "$published/linux-x86_64"
if [ ! -e "$published/release.tmupdate" ]; then
    publish_once updates/release.tmupdate "$published/release.tmupdate" 0644
fi
if [ ! -e "$published/linux-x86_64/release.tmupdate" ]; then
    publish_once updates/linux-x86_64/release.tmupdate "$published/linux-x86_64/release.tmupdate" 0644
fi

if [ -e "$verification/revoke-requested" ] || [ -e "$verification/revoked" ]; then
    finish_revocation
else
    publish_once "$config/ca.crt" "$verification/ca.crt" 0644
    if [ ! -s "$verification_digest" ] || [ ! -s "$verification_password" ]; then
        if [ ! -d "$verification_prepared" ]; then
            rm -f "$verification_digest" "$verification_password"
            draft=$(mktemp -d "$verification/draft.XXXXXX")
            mkdir -p "$draft/secrets/accounts"
            ./nas-service new-account --secrets "$draft/secrets" --account verification --local-only \
                --devices "$device" --password-file "$draft/verification.password"
            mv -nT "$draft" "$verification_prepared"
            sync
        fi
        test -s "$verification_prepared/verification.password"
        test -s "$verification_prepared/secrets/accounts/verification.sha256"
        publish_once "$verification_prepared/verification.password" "$verification_password" 0600
        publish_once "$verification_prepared/secrets/accounts/verification.sha256" "$verification_digest" 0600
        sync
    fi
    clean_verification_drafts
fi

printf '%s\n' 'HTTPS configured. Reader account: teamreader.' \
    'Admin-only password export: nas-private/teamreader.password' \
    'Public CA export: nas-private/ca.crt'

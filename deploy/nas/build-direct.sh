#!/bin/sh
set -eu

# Run in the repository root on Ubuntu 24.04 x86-64.
test "$(uname -m)" = x86_64
cargo build --locked --release -p tm-workgroup --example nas_direct
output=${1:-target/nas-service/nas-direct.tgz}
release=${CARGO_TARGET_DIR:-target}/release/examples/nas_direct
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
install -m 0700 "$release" "$tmp/nas_direct"
strip "$tmp/nas_direct"
chmod 0500 "$tmp/nas_direct"
cp -L /lib/x86_64-linux-gnu/libc.so.6 /lib/x86_64-linux-gnu/libm.so.6 \
    /lib/x86_64-linux-gnu/libgcc_s.so.1 /lib64/ld-linux-x86-64.so.2 "$tmp/"
(
    cd "$tmp"
    sha256sum nas_direct ld-linux-x86-64.so.2 libc.so.6 libm.so.6 libgcc_s.so.1 > SHA256SUMS
)
mkdir -p "$(dirname "$output")"
tar czf "$output" -C "$tmp" nas_direct ld-linux-x86-64.so.2 libc.so.6 libm.so.6 libgcc_s.so.1 SHA256SUMS
sha256sum "$output"

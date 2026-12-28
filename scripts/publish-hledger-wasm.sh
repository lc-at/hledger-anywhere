#!/bin/sh
# Publish the engine wasm.lock pins, as an asset of a GitHub release:
#   sh scripts/publish-hledger-wasm.sh wasm-v4
#
# Run after scripts/build-hledger-wasm.sh, once `size` and `sha256` in wasm.lock are the
# ones it printed. Needs `gh`, signed in with permission to create releases.
#
# From here rather than from CI: the engine takes an hour to build and is not in the
# repository, so this machine is the only one that has it.

set -eu

_here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$_here/.." && pwd)
engine="$root/artifacts/hledger.wasm"

die() { printf '%s\n' "$*" >&2; exit 1; }
lock_get() { awk -F'"' -v key="$1" '$0 ~ "^" key " *=" { print $2; exit }' "$root/wasm.lock"; }

[ $# -eq 1 ] || die "usage: sh scripts/publish-hledger-wasm.sh <tag, such as wasm-v4>"
tag=$1
[ -f "$engine" ] || die "there is no $engine; build it with scripts/build-hledger-wasm.sh"

# Every clone checks its download against the lock, so an asset that does not match it
# breaks their builds.
sha=$(lock_get sha256)
got=$(sha256sum "$engine" | cut -d' ' -f1)
[ "$got" = "$sha" ] || die "artifacts/hledger.wasm is $got, and wasm.lock pins $sha"

version=$(lock_get hledger_version)
cd "$root"
# An existing release is left alone: builds already pin the asset it has.
gh release create "$tag" "$engine" \
    --title "hledger $version for wasm32-wasi ($tag)" \
    --notes "hledger $version for wasm32-wasi. Pinned by wasm.lock (sha256 $sha)."

echo "Set url in wasm.lock to:"
gh release view "$tag" --json assets --jq '.assets[].url'

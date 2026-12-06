#!/usr/bin/env bash
# Regenerate or check a showcase integration's hashed Python lock.
#
#   showcase/scripts/lock-python-deps.sh <slug>            rewrite requirements.lock
#   showcase/scripts/lock-python-deps.sh --upgrade <slug>  rewrite it at the newest allowed versions
#   showcase/scripts/lock-python-deps.sh --check <slug>    fail if it is out of date
#
# `requirements.txt` holds the direct dependencies; `requirements.lock` is
# generated from it and pins the full dependency graph with hashes. The Docker
# build and CI install only from the lock (`--require-hashes --no-deps`), so a
# dependency only changes when someone edits requirements.txt, reruns this
# script and commits the new lock.
#
# Resolution is universal (every platform, Python >= 3.12, the Dockerfile's
# interpreter line), so the same lock serves the amd64 image, arm64 builds and
# local test runs. uv keeps the versions already in the lock unless
# requirements.txt requires otherwise, or `--upgrade` is given. Hashes always
# come fresh from the index: uv is seeded with the lock's version lines only,
# so `--check` also fails on a missing or altered hash. CI pins the uv version
# (showcase_validate.yml), because the lock's formatting is uv's.
set -euo pipefail

usage() {
  echo "usage: $0 [--check | --upgrade] <slug>" >&2
  exit 2
}

mode="write"
case "${1:-}" in
  --check) mode="check"; shift ;;
  --upgrade) mode="upgrade"; shift ;;
esac
[ $# -eq 1 ] || usage
slug=$1

command -v uv >/dev/null || {
  echo "error: uv is required (https://docs.astral.sh/uv/)" >&2
  exit 2
}

# The repo is the one this script lives in, wherever it is run from.
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
dir="$root/showcase/integrations/$slug"
lock="$dir/requirements.lock"
[ -f "$dir/requirements.txt" ] || {
  echo "error: $dir/requirements.txt not found" >&2
  exit 2
}
if [ "$mode" = check ] && [ ! -f "$lock" ]; then
  echo "error: showcase/integrations/$slug/requirements.lock is missing; run $0 $slug" >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
out="$tmp/requirements.lock"
# Seed the output with the lock's `name==version` lines, without hashes:
# uv keeps those versions, so PyPI publishing something newer changes nothing,
# but it fetches every hash again instead of copying it from the lock.
if [ "$mode" != upgrade ] && [ -f "$lock" ]; then
  grep -E '^[A-Za-z0-9]' "$lock" | sed -E 's/[[:space:]]*\\$//' >"$out"
fi

# Run from the integration so the lock's "via -r requirements.txt"
# annotations do not contain machine-specific paths. --no-config keeps a
# developer's uv.toml out of the result.
(
  cd "$dir"
  uv pip compile requirements.txt \
    --no-config \
    --universal \
    --python-version 3.12 \
    --generate-hashes \
    --custom-compile-command "showcase/scripts/lock-python-deps.sh $slug" \
    --quiet \
    --output-file "$out"
)

if [ "$mode" != check ]; then
  cp "$out" "$lock"
  echo "wrote showcase/integrations/$slug/requirements.lock"
  exit 0
fi

if ! diff -u "$lock" "$out"; then
  echo "error: showcase/integrations/$slug/requirements.lock does not match requirements.txt and the index's hashes; run $0 $slug and commit the result" >&2
  exit 1
fi
echo "showcase/integrations/$slug/requirements.lock is up to date"

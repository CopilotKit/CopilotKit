#!/usr/bin/env bash
# Regenerate or check a showcase integration's hashed Python lock.
#
#   showcase/scripts/lock-python-deps.sh <slug>          rewrite requirements.lock
#   showcase/scripts/lock-python-deps.sh --check <slug>  fail if it is out of date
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
# requirements.txt requires otherwise; pass UV_UPGRADE=1 to move everything to
# the newest allowed release. CI pins the uv version (showcase_validate.yml),
# because the lock's formatting is uv's.
set -euo pipefail

usage() {
  echo "usage: $0 [--check] <slug>" >&2
  exit 2
}

check=false
if [ "${1:-}" = "--check" ]; then
  check=true
  shift
fi
[ $# -eq 1 ] || usage
slug=$1

command -v uv >/dev/null || {
  echo "error: uv is required (https://docs.astral.sh/uv/)" >&2
  exit 2
}

root=$(git rev-parse --show-toplevel)
dir="$root/showcase/integrations/$slug"
[ -f "$dir/requirements.txt" ] || {
  echo "error: $dir/requirements.txt not found" >&2
  exit 2
}

compile() {
  # Run from the integration so the lock's "via -r requirements.txt"
  # annotations do not contain machine-specific paths.
  (
    cd "$dir"
    uv pip compile requirements.txt \
      --universal \
      --python-version 3.12 \
      --generate-hashes \
      --custom-compile-command "showcase/scripts/lock-python-deps.sh $slug" \
      --quiet \
      --output-file "$1"
  )
}

if ! $check; then
  compile requirements.lock
  echo "wrote showcase/integrations/$slug/requirements.lock"
  exit 0
fi

[ -f "$dir/requirements.lock" ] || {
  echo "error: showcase/integrations/$slug/requirements.lock is missing; run $0 $slug" >&2
  exit 1
}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Seed the output with the committed lock so uv prefers its versions: the
# check then fails only when requirements.txt and the lock disagree, not when
# PyPI publishes something newer.
cp "$dir/requirements.lock" "$tmp/requirements.lock"
compile "$tmp/requirements.lock"
if ! diff -u "$dir/requirements.lock" "$tmp/requirements.lock"; then
  echo "error: showcase/integrations/$slug/requirements.lock does not match requirements.txt; run $0 $slug and commit the result" >&2
  exit 1
fi
echo "showcase/integrations/$slug/requirements.lock is up to date"

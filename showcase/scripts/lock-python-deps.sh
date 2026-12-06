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
# requirements.txt requires otherwise, or `--upgrade` is given. Direct
# dependencies are exact pins, so `--upgrade` moves only transitive ones; to
# move a direct dependency, edit requirements.txt. Hashes always come fresh
# from the index: uv is seeded with the lock's version lines only.
#
# `--check` fails when the lock's versions, markers or annotations differ from
# a fresh resolve, or when the lock has a hash the index does not list. A file
# the index has but the lock lacks (a wheel uploaded later to a locked version)
# is only a warning, so a PyPI upload cannot fail unrelated pull requests;
# regenerating picks it up, and the Docker build installs wheels only, so a
# platform without a locked hash fails there.
#
# CI uses uv 0.13.1 (showcase_validate.yml); the script warns when the local uv
# differs, because the lock's formatting is uv's. UV_* environment variables
# are ignored so local settings cannot change the result. Run the script by its
# path in the repo, not through a symlink: it finds the repo from that path.
set -euo pipefail

ci_uv_version=0.13.1  # keep in step with showcase_validate.yml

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
while IFS= read -r var; do unset "$var"; done < <(compgen -e | grep '^UV_' || true)
uv_version=$(uv --version | awk '{print $2}')
if [ "$uv_version" != "$ci_uv_version" ]; then
  echo "warning: uv $uv_version differs from CI's $ci_uv_version; if the lock's formatting changes, install uv $ci_uv_version" >&2
fi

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
# An empty or unreadable lock seeds nothing, so it is simply regenerated.
if [ "$mode" != upgrade ] && [ -f "$lock" ]; then
  { grep -E '^[A-Za-z0-9]' "$lock" || true; } | sed -E 's/[[:space:]]*\\$//' >"$out"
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

# Everything but the hashes must match exactly.
strip_hashes() { grep -vE '^[[:space:]]+--hash=' "$1" | sed -E 's/[[:space:]]*\\$//'; }
# One "requirement<TAB>hash" line per hash, sorted.
hash_pairs() {
  awk '/^[A-Za-z0-9]/ { req = $0; sub(/[[:space:]]*\\$/, "", req) }
       /--hash=/ { h = $0; sub(/^.*--hash=/, "", h); sub(/[[:space:]]*\\$/, "", h); print req "\t" h }' "$1" | LC_ALL=C sort
}

rel="showcase/integrations/$slug/requirements.lock"
if ! diff -u <(strip_hashes "$lock") <(strip_hashes "$out"); then
  echo "error: $rel does not match requirements.txt; run $0 $slug and commit the result" >&2
  exit 1
fi
hash_pairs "$lock" >"$tmp/lock.hashes"
hash_pairs "$out" >"$tmp/index.hashes"
unknown=$(LC_ALL=C comm -23 "$tmp/lock.hashes" "$tmp/index.hashes")
if [ -n "$unknown" ]; then
  printf '%s\n' "$unknown" >&2
  echo "error: $rel has hashes the index does not list (above); run $0 $slug and commit the result" >&2
  exit 1
fi
missing=$(LC_ALL=C comm -13 "$tmp/lock.hashes" "$tmp/index.hashes")
if [ -n "$missing" ]; then
  printf '%s\n' "$missing" >&2
  echo "warning: the index has files $rel does not hash (above), probably uploaded after it was generated; run $0 $slug to add them" >&2
fi
echo "$rel is up to date"

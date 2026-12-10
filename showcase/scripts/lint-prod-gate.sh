#!/usr/bin/env bash
# Verify production image pins and the branch-backed docs-v2 deployment after
# promotion. Health and equivalence checks alone do not catch mutable image tags.
# Any finding (exit 1) or CLI error (exit 2) fails the run.

# Usage:
#   RAILWAY_TOKEN=... scripts/lint-prod-gate.sh
#
# Env:
#   RAILWAY_TOKEN  (required by bin/railway lint-prod to read the prod snapshot;
#                  this wrapper does not consult it directly — bin/railway does).
#   RAILWAY_BIN    (optional) path to the railway CLI (default: sibling
#                  ../bin/railway). Overridable for testing.

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SHOWCASE_DIR="$(dirname "$HERE")"
RAILWAY_BIN="${RAILWAY_BIN:-$SHOWCASE_DIR/bin/railway}"

# Validate the railway CLI up front. Without this, a missing/non-executable
# binary makes the lint-prod invocation fail with 126/127 — fail loud with a
# clear message instead of a cryptic exec error. `-x` covers an absolute path;
# `command -v` covers RAILWAY_BIN being a bare PATH command name.
if [ ! -x "$RAILWAY_BIN" ] && ! command -v "$RAILWAY_BIN" >/dev/null 2>&1; then
  echo "::error::lint-prod-gate: RAILWAY_BIN '$RAILWAY_BIN' is missing or not executable; cannot run the pinned-ness gate." >&2
  exit 1
fi

echo "==> $RAILWAY_BIN lint-prod"
# Run the gate. lint-prod exits 1 on findings (an unpinned prod service) and 2 on
# a hard error; either is a step failure. We capture the rc explicitly (rather
# than relying on `set -e`, which is intentionally off) so the failure message
# below is precise about which service(s) tripped — lint-prod already prints the
# per-service findings to stdout, which CI surfaces.
"$RAILWAY_BIN" lint-prod
rc=$?

if [ "$rc" -ne 0 ]; then
  echo "::error::lint-prod-gate: production deployment source verification failed (bin/railway lint-prod exit $rc). See the findings above." >&2
fi
exit "$rc"

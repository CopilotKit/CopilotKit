#!/usr/bin/env bash
# Vercel "Ignored Build Step" for the example apps.
#
# Usage, in the app's vercel.json:
#   "ignoreCommand": "bash ../../../scripts/vercel/ignore-build.sh <nx-project>"
#
# Exit 0 = skip the build. Any other exit = build.
# Nx decides if the project or one of its workspace deps changed since the last
# deployment (VERCEL_GIT_PREVIOUS_SHA). If we cannot tell, we build (fail open).
#
# We call Nx directly and not nx-ignore: nx-ignore checks the base with
# `git show`, which overflows on a large commit and then silently compares only
# HEAD^ to HEAD. That can skip a build that must run.
set -u -o pipefail

project="${1:?usage: ignore-build.sh <nx-project>}"
build() { echo "≫ $1 Build."; exit 1; }

cd "$(git rev-parse --show-toplevel)" || build "Not in a git repo."

base="${VERCEL_GIT_PREVIOUS_SHA:-}"
[ -n "$base" ] || build "No previous deployment SHA."

# Vercel makes a shallow clone. Get the base commit if the clone does not have it.
# The Vercel clone cannot fetch from origin, so also try the public repo URL.
if ! git cat-file -e "${base}^{commit}" 2>/dev/null; then
  echo "≫ Base ${base} is not in the clone. Fetch it."
  git fetch --quiet --depth=1 origin "$base" 2>/dev/null ||
    git fetch --quiet --depth=1 \
      "https://github.com/${VERCEL_GIT_REPO_OWNER:-CopilotKit}/${VERCEL_GIT_REPO_SLUG:-CopilotKit}.git" \
      "$base" 2>/dev/null || true
fi
git cat-file -e "${base}^{commit}" 2>/dev/null || build "Cannot get base ${base}."

# Vercel can restore node_modules from its build cache. If it has Nx, use it.
# If not, install only Nx (the version the repo uses) in a temp folder. The full
# install runs later, and only if we build.
linked=""
if [ ! -x node_modules/.bin/nx ]; then
  [ ! -e node_modules ] || build "node_modules exists but has no Nx."
  nx_version="$(node -p "require('./package.json').devDependencies.nx")" || build "Cannot read the Nx version."
  tmp="$(mktemp -d)"
  npm install --silent --no-save --no-package-lock --no-audit --no-fund \
    --prefix "$tmp" "nx@${nx_version}" >/dev/null 2>&1 || build "Cannot install nx@${nx_version}."
  ln -s "$tmp/node_modules" node_modules
  linked=1
fi

echo "≫ Nx: is ${project} affected by ${base}..HEAD?"
affected="$(NX_DAEMON=false NX_NO_CLOUD=true node_modules/.bin/nx show projects \
  --affected --base="$base" --head=HEAD --json 2>/dev/null | tail -n 1)"
status=$?
[ -z "$linked" ] || rm -f node_modules
[ "$status" -eq 0 ] || build "Nx failed."

AFFECTED="$affected" PROJECT="$project" node -e '
  const list = JSON.parse(process.env.AFFECTED);
  process.exit(list.includes(process.env.PROJECT) ? 1 : 0);
'
case $? in
  0) echo "≫ ${project} is not affected. Skip the build."; exit 0 ;;
  1) build "${project} is affected." ;;
  *) build "Cannot read the Nx result." ;;
esac

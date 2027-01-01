# Source this before reading browser configuration or starting a child.
if [ "$(/usr/bin/uname -s)" = Darwin ]; then
  printf '%s\n' 'Mac host browser execution is disabled. See scripts/local-browser/README.md for isolated suites.' >&2
  exit 1
fi

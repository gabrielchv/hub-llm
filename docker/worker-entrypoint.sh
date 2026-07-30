#!/usr/bin/env bash
# Chrome runs headful under a virtual display: verified that headless is 403'd by
# Cloudflare (OLX) and Radware (Magazine Luiza) even with a real Chrome binary.
set -euo pipefail

if [ ! -e /tmp/.X11-unix/X99 ]; then
  Xvfb :99 -screen 0 1366x900x24 -nolisten tcp &
  for _ in $(seq 1 40); do
    if xdpyinfo -display :99 >/dev/null 2>&1; then break; fi
    sleep 0.25
  done
fi

# Apply the schema before anything queries it; the DDL is idempotent.
pnpm db:migrate

exec "$@"

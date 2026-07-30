#!/usr/bin/env bash
# Start a virtual display, then run the API (headful Chrome needs a DISPLAY).
set -e
rm -f /tmp/.X99-lock 2>/dev/null || true
Xvfb :99 -screen 0 1366x900x24 -nolisten tcp &
export DISPLAY=:99
# Give Xvfb a moment to come up before Chrome may be launched.
sleep 1
exec uvicorn scraper.app:app --host 0.0.0.0 --port 8090 --workers 1

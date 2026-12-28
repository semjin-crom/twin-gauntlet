#!/usr/bin/env bash
# Production executor launcher (systemd unit:
# twin-gauntlet-executor-prod). The Daytona API key is injected by a
# vault helper (DAYTONA_KEY_HELPER) at exec time; the Convex executor
# token is read from executor/.token-prod (chmod 600, git-ignored,
# never printed). DAYTONA_KEY_HELPER and EXECUTOR_PYTHON are set by
# the systemd unit — they are operator-local paths.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DAYTONA_KEY_HELPER:?set DAYTONA_KEY_HELPER to the vault key-injection helper}"
: "${EXECUTOR_PYTHON:?set EXECUTOR_PYTHON to a python with the daytona SDK}"
export TG_CONVEX_SITE="https://next-leopard-636.convex.site"
export TG_EXECUTOR_TOKEN="$(cat executor/.token-prod)"
exec python3 "$DAYTONA_KEY_HELPER" "$EXECUTOR_PYTHON" \
  "$PWD/executor/executor.py"

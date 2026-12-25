#!/usr/bin/env bash
# Runs the DEMO image (build it first: `just demo`). Mounts $DEMO_REPO (default: $PWD) read-only at /repo.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$here/lib.sh"
host="${DEMO_BIND_HOST:-127.0.0.1}"
port="${DEMO_PORT:-3660}"
demo_check_bind "$host"
# docker -p needs an IPv6 address in brackets.
case "$host" in \[*) ;; *:*) host="[$host]" ;; esac
exec docker run --rm --name "${DEMO_NAME:-knowhow-demo}" --cpus=4 --memory=16g --memory-swap=16g \
  -e KNOWHOW_DEMO_ACK=1 \
  -e LLM_PROVIDER -e LLM_BASE_URL -e LLM_MODEL -e ENRICHMENT_ENABLED \
  -p "${host}:${port}:3660" \
  -v "${DEMO_REPO:-$PWD}:/repo:ro" -v knowhow-demo-data:/data \
  "${DEMO_IMAGE:-knowhow-demo:local}"

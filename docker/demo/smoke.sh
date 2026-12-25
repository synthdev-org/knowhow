#!/usr/bin/env bash
# DEMO smoke test: builds nothing; needs knowhow-demo:local. Indexes a tiny fixture repo, searches via MCP.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
name=knowhow-demo-smoke
port="${DEMO_PORT:-3661}"
fix=$(mktemp -d)
log=$(mktemp)
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; docker volume rm -f "${name}-data" >/dev/null 2>&1 || true; rm -rf "$fix" "$log"; }
trap cleanup EXIT
git -C "$fix" init -q -b main
printf 'export function zorblaxQuuxify(n: number) {\n  // zorblax quux frobnicates the widget ledger\n  return n * 42;\n}\n' > "$fix/zorblax.ts"
git -C "$fix" add . && git -C "$fix" -c user.name=t -c user.email=t@t commit -qm init
docker run -d --name "$name" --cpus=4 --memory=16g --memory-swap=16g -e KNOWHOW_DEMO_ACK=1 \
  -p "127.0.0.1:${port}:3660" -v "$fix:/repo:ro" -v "${name}-data:/data" "${DEMO_IMAGE:-knowhow-demo:local}" >/dev/null
for _ in $(seq 180); do docker logs "$name" 2>&1 | grep -q 'API key  :' && break; [ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] || break; sleep 2; done
docker logs "$name" >"$log" 2>&1
key=$(sed -nE 's/^ *API key  : (.*)$/\1/p' "$log")
[ -n "$key" ] || { cat "$log"; echo "FAIL: no credentials printed"; exit 1; }
for p in /admin/ /wiki /skills/knowhow/SKILL.md /install.sh; do
  echo "GET $p -> $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}$p")"
done
mcp() { curl -s "http://127.0.0.1:${port}/mcp" -H "Authorization: Bearer $key" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' -d "$1"; }
mcp '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' >/dev/null
for _ in $(seq 90); do
  out=$(mcp '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"knowhow_search","arguments":{"query":"zorblax quux frobnicates widget ledger"}}}')
  if printf '%s' "$out" | grep -q zorblax; then echo "PASS: indexed fixture found via MCP"; exit 0; fi
  sleep 5
done
echo "FAIL: fixture not found; last response: $out"; docker logs "$name" 2>&1 | tail -30; exit 1

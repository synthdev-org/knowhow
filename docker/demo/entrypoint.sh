#!/usr/bin/env bash
# DEMO supervisor: postgres + caddy + apps/server in one container. NOT for production.
# Steps: banner, postgres, caddy, server (no connector), claim install, restart server with the code
# connector on /repo, print credentials once. Any child exiting stops the container.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$here/lib.sh"

PGBIN=/usr/lib/postgresql/16/bin
DATA=/data
PGDATA=$DATA/pg
SECRETS=$DATA/secrets
BASE=http://127.0.0.1:3660

banner() {
  cat <<'B'
==============================================================================
  KNOWHOW DEMO -- NOT FOR PRODUCTION
  Single container, throwaway credentials, no hardening, enrichment OFF.
  Do not expose this port beyond your own machine.
==============================================================================
B
}

banner
if [ "${KNOWHOW_DEMO_ACK:-}" != "1" ]; then
  echo "refusing to start: set KNOWHOW_DEMO_ACK=1 to acknowledge this is a demo (docker/demo/run.sh does it)" >&2
  exit 1
fi

mkdir -p "$DATA"
touch "$DATA/.keep"
chown postgres:postgres "$DATA" 2>/dev/null || true
install -d -o postgres -g postgres -m 700 "$PGDATA"
install -d -o node -g node "$DATA/home"
umask 077
[ -f "$SECRETS" ] || { printf 'PGPASS=%s\nADMIN_PASSWORD=%s\nSIGNING_KEY=%s\n' "$(openssl rand -hex 16)" "$(openssl rand -hex 12)" "$(openssl rand -base64 32)" > "$SECRETS"; }
# shellcheck disable=SC1090
. "$SECRETS"

pids=()
# server_pid too: the claim-phase server is not in pids, and would outlive an early exit.
cleanup() { for p in "${pids[@]:-}" "${server_pid:-}"; do [ -n "$p" ] && { kill "$p" 2>/dev/null || true; }; done; return 0; }
trap cleanup EXIT
trap 'exit 143' TERM INT

# --- postgres ---
if [ ! -f "$PGDATA/PG_VERSION" ]; then
  echo "demo: initialising postgres"
  pwf=$(mktemp); printf '%s' "$PGPASS" > "$pwf"; chown postgres "$pwf"
  gosu postgres "$PGBIN/initdb" -D "$PGDATA" -U knowhow --pwfile="$pwf" --auth=scram-sha-256 >/dev/null
  rm -f "$pwf"
fi
gosu postgres "$PGBIN/postgres" -D "$PGDATA" -c listen_addresses=127.0.0.1 \
  -c shared_preload_libraries=age -c session_preload_libraries=age >"$DATA/postgres.log" 2>&1 &
pids+=($!)
export PGPASSWORD="$PGPASS"
for _ in $(seq 60); do "$PGBIN/pg_isready" -h 127.0.0.1 -q && break; sleep 1; done
"$PGBIN/pg_isready" -h 127.0.0.1 -q || { echo "demo: postgres did not start; see $DATA/postgres.log" >&2; exit 1; }
# Idempotent (not "first start only"): a start that died between initdb and createdb must resume, not boot a server with no database.
# Captured, not piped to `grep -q`: with pipefail an early grep exit can SIGPIPE psql and read as "missing".
have_db=$("$PGBIN/psql" -h 127.0.0.1 -U knowhow -d postgres -tAqc "select 1 from pg_database where datname = 'knowhow'")
[ "$have_db" = 1 ] || "$PGBIN/createdb" -h 127.0.0.1 -U knowhow knowhow
"$PGBIN/psql" -h 127.0.0.1 -U knowhow -d knowhow -q -f /opt/demo/001-extensions.sql

# --- caddy ---
caddy run --config /opt/demo/Caddyfile --adapter caddyfile >"$DATA/caddy.log" 2>&1 &
pids+=($!)

# --- server ---
server_pid=""
start_server() {
  local extra=("$@")
  gosu node env \
    HOME="$DATA/home" NODE_ENV=production NODE_OPTIONS=--max-old-space-size=4096 \
    TENANCY_DEFAULT_DB_URL="postgres://knowhow:$PGPASS@127.0.0.1:5432/knowhow" \
    POSTGRES_DB=knowhow POSTGRES_USER=knowhow POSTGRES_PASSWORD="$PGPASS" \
    MCP_SERVER_PORT=3600 WIKI_HTTP_PORT=3610 SKILLS_HTTP_PORT=3620 ACCOUNTS_HTTP_PORT=3630 \
    ADMIN_HTTP_PORT=3640 CONNECTORS_WEBHOOK_HTTP_PORT=3650 CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY="$SIGNING_KEY" \
    ACCOUNTS_HTTP_TRANSPORT_ENABLED=true ADMIN_UI_ENABLED=true \
    SEARCH_RERANK_ENABLED="${SEARCH_RERANK_ENABLED:-false}" ENRICHMENT_ENABLED="${ENRICHMENT_ENABLED:-false}" \
    "${extra[@]}" \
    sh -c 'cd /app/apps/server && exec node dist/bundle/main.js' &
  server_pid=$!
}
stop_server() { [ -n "$server_pid" ] && kill "$server_pid" 2>/dev/null && wait "$server_pid" 2>/dev/null || true; }
wait_server() {
  for _ in $(seq 120); do
    curl -fs http://127.0.0.1:3630/api/accounts/csrf >/dev/null 2>&1 && return 0
    kill -0 "$server_pid" 2>/dev/null || { echo "demo: server exited during boot" >&2; exit 1; }
    sleep 1
  done
  echo "demo: server did not become healthy" >&2; exit 1
}

# --- claim (first start only) ---
if [ ! -f "$DATA/claimed" ]; then
  start_server; wait_server
  # Resumable: a prior start may have registered and then died before `claimed` was written (see demo_claim).
  demo_claim "$BASE" admin@example.com "$ADMIN_PASSWORD" > "$DATA/claim.tmp" || { rm -f "$DATA/claim.tmp"; exit 1; }
  mv "$DATA/claim.tmp" "$DATA/claim"
  touch "$DATA/claimed"
  stop_server
fi
# shellcheck disable=SC1091
. "$DATA/claim"

# --- code connector on the mounted repo ---
connector=()
if [ ! -d /repo ]; then
  echo "demo: no /repo mount; nothing will be indexed. Run with: -v \"\$PWD:/repo:ro\"" >&2
else
  git config --global --add safe.directory /repo
  gosu node env HOME="$DATA/home" git config --global --add safe.directory /repo
  if branch=$(git -C /repo rev-parse --abbrev-ref HEAD 2>/dev/null) && [ "$branch" != HEAD ]; then
    connector=(CONNECTORS_CODE_ENABLED=true "CONNECTORS_CODE_INSTANCES=$(demo_code_instances "$TENANT" "$branch")")
  else
    echo "demo: /repo is not a git work tree with a checked-out branch; nothing will be indexed" >&2
  fi
fi
start_server "${connector[@]}"; wait_server
pids+=("$server_pid")

cat <<EOF

------------------------------------------------------------------------------
 DEMO ready (credentials are printed to this log; they stay in the $DATA volume)
   Admin UI : http://localhost:3660/admin   (admin@example.com / $ADMIN_PASSWORD)
   MCP URL  : http://localhost:3660/mcp
   API key  : $API_KEY
   Claude   : claude mcp add --transport http knowhow http://localhost:3660/mcp --header "Authorization: Bearer $API_KEY"
 Indexing /repo can take minutes (local CPU embeddings). Enrichment (LLM) is OFF; to turn it on pass
 -e LLM_PROVIDER=lm-studio -e LLM_BASE_URL=... -e LLM_MODEL=... -e ENRICHMENT_ENABLED=true to run.sh.
------------------------------------------------------------------------------
EOF

wait -n "${pids[@]}" || true
echo "demo: a child process exited; stopping" >&2
exit 1

# shellcheck shell=bash
# Shared helpers for the DEMO scripts (run.sh, entrypoint.sh). Sourced, never executed.

# demo_check_bind HOST: succeed only for a loopback host unless DEMO_ALLOW_NON_LOOPBACK=1.
demo_check_bind() {
  case "$1" in
    127.*|::1|"[::1]"|localhost) return 0 ;;
  esac
  if [ "${DEMO_ALLOW_NON_LOOPBACK:-}" = "1" ]; then return 0; fi
  echo "refusing to publish the DEMO on non-loopback host '$1' (set DEMO_ALLOW_NON_LOOPBACK=1 to override; the demo has no hardening)" >&2
  return 1
}

# demo_code_instances TENANT BRANCH: prints the CONNECTORS_CODE_INSTANCES JSON for the mounted /repo.
demo_code_instances() {
  DEMO_TENANT="$1" DEMO_BRANCH="$2" node -e '
    process.stdout.write(JSON.stringify([{
      source: "code", key: "demo", tenant_id: process.env.DEMO_TENANT,
      defaults: { trust_tier: 2, sensitivity: "internal" },
      containers: [{ key: "repo", scopes: ["repo"], repo: "repo", repo_path: "/repo", branch: process.env.DEMO_BRANCH }],
    }]));'
}

# demo_claim BASE EMAIL PASSWORD: first-run claim, resumable. Registers the demo tenant and mints an API key; prints
# `TENANT=..`/`API_KEY=..`. A 409 on register (an earlier start registered, then died before writing `claimed`) is
# resumed ONLY if logging in with this script's own generated PASSWORD succeeds; otherwise someone else holds the claim.
demo_claim() {
  local base="$1" email="$2" password="$3" csrf hdrs body code tenant session key
  csrf=$(curl -fs "$base/api/accounts/csrf" | sed -E 's/.*"csrfToken":"([^"]+)".*/\1/') || return 1
  hdrs=$(mktemp)
  post() { # post PATH JSON [SESSION]: body to stdout, HTTP status to the last line
    curl -s -D "$hdrs" -w '\n%{http_code}' -X POST "$base$1" -H 'Content-Type: application/json' -H "x-csrf-token: $csrf" \
      -H "Cookie: knowhow_csrf=$csrf${3:+; knowhow_session=$3}" -d "$2"
  }
  body=$(post /api/accounts/register "{\"companyKey\":\"demo\",\"companyName\":\"Demo\",\"adminEmail\":\"$email\",\"adminPassword\":\"$password\"}")
  code=${body##*$'\n'}
  if [ "$code" = 409 ]; then
    echo "demo: install already registered; trying to resume with the generated demo password" >&2
    body=$(post /api/accounts/login "{\"email\":\"$email\",\"password\":\"$password\"}")
    code=${body##*$'\n'}
    if [ "$code" != 200 ]; then
      rm -f "$hdrs"
      echo "demo: install was already claimed by someone else (login with the demo password failed, HTTP $code); remove the data volume to start over" >&2
      return 1
    fi
  elif [ "$code" != 200 ] && [ "$code" != 201 ]; then
    rm -f "$hdrs"
    echo "demo: registering the demo tenant failed (HTTP $code)" >&2
    return 1
  fi
  tenant=$(printf '%s' "$body" | sed -E 's/.*"tenantId":"([^"]+)".*/\1/' | head -n1)
  session=$(grep -i '^set-cookie: knowhow_session=' "$hdrs" | sed -E 's/^[^=]+=([^;]+);.*/\1/' | tr -d '\r')
  rm -f "$hdrs"
  hdrs=$(mktemp)
  body=$(post /api/accounts/api-keys '{"accessLevel":"internal","subject":"demo"}' "$session")
  rm -f "$hdrs"
  code=${body##*$'\n'}
  key=$(printf '%s' "$body" | sed -E 's/.*"token":"([^"]+)".*/\1/' | head -n1)
  case "$code" in 200|201) ;; *) echo "demo: creating the API key failed (HTTP $code); the next start resumes" >&2; return 1 ;; esac
  [ -n "$tenant" ] && [ -n "$session" ] && [ -n "$key" ] || { echo "demo: unexpected claim response" >&2; return 1; }
  printf 'TENANT=%s\nAPI_KEY=%s\n' "$tenant" "$key"
}

#!/usr/bin/env bash
# Overnight unattended-testing supervisor loop for knowhow.
#
# Repeatedly invokes `claude -p` (a fresh process per run — no memory
# carries over except through scripts/auto-testing/logs/session-log.md and
# git history) to play one scenario from scenarios.md end to end: seed
# minimal state, drive the real wiki/admin UI (or the knowhow-axi CLI) via
# browser automation, root-cause and fix any bug found under
# docs/rules/architecture.md + docs/rules/rule-testing.md, commit on the
# current branch. This script owns only the loop (budget, timeout, failure
# tolerance, STOP handling) — all task logic lives in prompt.md.
#
# Usage:
#   scripts/auto-testing/run-overnight.sh
#
# Config (env vars, all optional):
#   TIME_BUDGET_SECONDS         default 28800 (8h)
#   MAX_RUNS                    default 20
#   PER_RUN_TIMEOUT_SECONDS     default 2700 (45m)
#   MAX_CONSECUTIVE_FAILURES    default 5
#   SLEEP_BETWEEN_RUNS_SECONDS  default 30
#   ALLOW_DIRTY_START           unset by default — set to 1 to skip the
#                                uncommitted-work preflight check
#
# Stop gracefully at any point by creating scripts/auto-testing/STOP —
# checked at the top of every iteration. Remove it yourself before the next
# run; this script never deletes it for you, so a STOP you left in place on
# purpose can't be silently cleared by a later invocation.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
LOG_DIR="${SCRIPT_DIR}/logs"
STOP_FILE="${SCRIPT_DIR}/STOP"
PROMPT_FILE="${SCRIPT_DIR}/prompt.md"

TIME_BUDGET_SECONDS="${TIME_BUDGET_SECONDS:-28800}"
MAX_RUNS="${MAX_RUNS:-20}"
PER_RUN_TIMEOUT_SECONDS="${PER_RUN_TIMEOUT_SECONDS:-2700}"
MAX_CONSECUTIVE_FAILURES="${MAX_CONSECUTIVE_FAILURES:-5}"
SLEEP_BETWEEN_RUNS_SECONDS="${SLEEP_BETWEEN_RUNS_SECONDS:-30}"

cd "${REPO_ROOT}"

branch="$(git rev-parse --abbrev-ref HEAD)"
if [[ "${branch}" == "main" || "${branch}" == "master" ]]; then
  echo "warning: running on '${branch}' — this loop commits fixes unattended directly to it, with no feature-branch isolation." >&2
fi

if [[ -z "${ALLOW_DIRTY_START:-}" ]] && [[ -n "$(git status --porcelain)" ]]; then
  echo "working tree has uncommitted changes — commit or stash first, or set ALLOW_DIRTY_START=1 to proceed anyway." >&2
  exit 1
fi

if [[ -f "${STOP_FILE}" ]]; then
  echo "a STOP file already exists at ${STOP_FILE} — remove it yourself once you're sure it's safe to start, then re-run." >&2
  exit 1
fi

if ! command -v claude >/dev/null 2>&1; then
  echo "claude CLI not found on PATH." >&2
  exit 1
fi

if [[ ! -f "${PROMPT_FILE}" ]]; then
  echo "missing ${PROMPT_FILE}" >&2
  exit 1
fi

mkdir -p "${LOG_DIR}"

start_time="${SECONDS}"
run_count=0
consecutive_failures=0

echo "starting overnight run on branch '${branch}': budget=${TIME_BUDGET_SECONDS}s max_runs=${MAX_RUNS} per_run_timeout=${PER_RUN_TIMEOUT_SECONDS}s"

while true; do
  if [[ -f "${STOP_FILE}" ]]; then
    echo "STOP file present — exiting gracefully."
    break
  fi

  elapsed=$(( SECONDS - start_time ))
  if (( elapsed >= TIME_BUDGET_SECONDS )); then
    echo "time budget exhausted (${elapsed}s elapsed) — stopping."
    break
  fi

  if (( run_count >= MAX_RUNS )); then
    echo "run-count cap reached (${MAX_RUNS}) — stopping."
    break
  fi

  run_count=$(( run_count + 1 ))
  timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
  log_file="${LOG_DIR}/run-${timestamp}.log"

  echo "[run ${run_count}] $(date -u --iso-8601=seconds) — starting, log: ${log_file}"

  # -u ANTHROPIC_API_KEY: this loop is meant to run under `claude`'s normal
  # claude.ai login. If the invoking shell happens to have an
  # ANTHROPIC_API_KEY set (e.g. inherited from a parent `claude` process
  # that launched this script), the nested `claude -p` below prefers it over
  # the login session — and if that key is invalid/unrelated, every run
  # fails at authentication before doing any work at all.
  timeout "${PER_RUN_TIMEOUT_SECONDS}" env -u ANTHROPIC_API_KEY \
    claude -p "$(cat "${PROMPT_FILE}")" \
    --dangerously-skip-permissions --chrome \
    >"${log_file}" 2>&1
  exit_code=$?

  if (( exit_code == 0 )); then
    consecutive_failures=0
    echo "[run ${run_count}] finished ok"
  else
    consecutive_failures=$(( consecutive_failures + 1 ))
    echo "[run ${run_count}] finished with exit code ${exit_code} (${consecutive_failures} consecutive failure(s)) — see ${log_file}"
  fi

  if (( consecutive_failures >= MAX_CONSECUTIVE_FAILURES )); then
    echo "hit ${MAX_CONSECUTIVE_FAILURES} consecutive failures — aborting rather than burning the rest of the budget on a broken environment."
    break
  fi

  sleep "${SLEEP_BETWEEN_RUNS_SECONDS}"
done

echo "done — ${run_count} run(s) in $(( SECONDS - start_time ))s. Coverage/open issues: ${LOG_DIR}/session-log.md"

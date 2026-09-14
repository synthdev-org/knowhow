# `roles/alerting` — managed-environment cutover/reachability alerting

Wires `tools/managed-alert-check.ts` (`plan-knowhow-phase-3.md` Phase 4,
"'Structured log is the alerting hook,' stated honestly") into a real cron
job with a real notification mechanism — closing that script's own
documented "Wiring into a real notification channel — TODO for the
operator" gap. Runs only against the `managed` group
(`infra/ansible/playbook.yml` — this role has no internal host guard,
that's the play's job). Self-hosted-enterprise alerting remains the
customer's own operational responsibility; this role is never applied
against a customer's own deployment.

## What the role does

Every 5 minutes (`knowhow_alerting_cron_minute`), as
`knowhow_service_user`, `managed-alert-check.sh` runs
`pnpm ops:managed-alert-check` (which greps recent `server` container logs
for the four Phase 4 cutover paging events and checks `/health`
reachability — see that script's own header comment). Only if it exits 0
(no findings) does the wrapper ping `knowhow_alerting_healthcheck_ping_url`
(e.g. a healthchecks.io check) — the same dead-man's-switch mechanism
`roles/backup` already established for the nightly backup. A failed run, a
crashed cron, or a genuine finding all mean no ping, so the monitoring
service's own grace-period alert is what actually notifies a human — the
concrete answer to "who is watching this," which this system otherwise has
no infrastructure for at all.

## Induced-failure drill — run this once as part of shipping this role for real

`plan-knowhow-phase-3.md` Phase 4's own Acceptance criterion requires the
managed-environment alert to be "confirmed actually configured and firing
on a deliberately-induced test event" before that phase is considered
shipped there — not left as an assumed-working cron entry. This is that
drill.

1. Configure a real `knowhow_alerting_healthcheck_ping_url` (a
   healthchecks.io check, or equivalent, with a short grace period — a few
   minutes is enough for this drill) and apply this role.
2. Confirm the dead-man's-switch itself works first: wait one cron
   interval past the grace period with everything healthy — the monitoring
   service should show a recent successful check-in.
3. **Induce a real finding** — the simplest reliable way is to point
   `MANAGED_ALERT_HEALTH_URL` at an address nothing is listening on for one
   run (e.g. temporarily override it in `managed-alert-check.env` to
   `http://127.0.0.1:1/health`, or briefly stop the `server` compose
   service). Wait for the next cron tick.
4. Confirm `managed-alert-check.log` shows the induced finding and a
   non-zero exit, and that **no** healthcheck ping was sent for that run
   (check the wrapper script's own log line: "NOT pinging healthcheck so
   the dead-man's-switch fires").
5. Wait past the monitoring service's grace period and confirm it actually
   alerts (the notification you configured on the monitoring side — email,
   Slack, PagerDuty, whatever channel you attached to the check — actually
   arrives). This is the step that proves the whole chain, not just this
   role's own log file.
6. Revert the induced failure (undo step 3) and confirm the next clean run
   resumes pinging and the monitoring service clears the alert.

Record when this drill was last run and by whom somewhere durable (e.g. a
note in this deployment's own ops log) — the same "prove it, don't assume
it" discipline `roles/backup`'s own restore drill already documents.

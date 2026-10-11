# `roles/cross-tenant-audit` — nightly cross-tenant-link audit + remediation role provisioning

Implements `docs/plans/plan-workstream-d.md` Phase 2's "Cross-tenant-leakage audit toolchain".
Wired to `hosts: dogfood` in `infra/ansible/playbook.yml`.

## Why `hosts: dogfood`, not `hosts: managed` (unlike `roles/backup`/`roles/alerting`)

`roles/backup` and `roles/alerting` are both wired only to the `managed` group, which
`infra/ansible/inventory.yml` lists with zero hosts (`hosts: {}`) as of this writing — the managed
environment was fully dropped per `docs/ops/hosting.md`'s 2026-09-10 update, and neither role has
ever actually run against a live host. Copying that scoping here would ship this plan's own
highest-severity-risk mitigation (see the plan's Security review, "Cross-tenant leakage is this
plan's single highest-severity risk") as dead code on the only environment that currently exists.
This role reuses `roles/backup`'s *shape* (credential templating, wrapper script, healthcheck ping)
but deliberately not its *host-group scoping*.

## What the role does

**Role provisioning** (runs on every deploy, after the `knowhow` role has started the compose
stack): applies `templates/grant-cross-tenant-audit.sql.j2` inside the `postgres` container,
provisioning two dedicated, least-privilege, non-superuser, non-`BYPASSRLS` Postgres roles —
`cross_tenant_audit_reader` (`SELECT` on `entities`/`links`/`tenancy.tenant`, nothing else) and
`cross_tenant_delete_only` (`DELETE` + column-level `SELECT (id)` on `links`, `INSERT` on
`cross_tenant_link_backup`, nothing else, no grant on `tenancy.tenant` at all) — then verifies the
exact grant shape via `templates/verify-cross-tenant-audit-grants.sql.j2` and an
`ansible.builtin.assert`, mirroring `roles/knowhow`'s own `identity_resolution` grant-template +
post-deploy-assert shape.

**Nightly cron** (`knowhow_cross_tenant_audit_cron_hour`/`_minute`, default 02:15 UTC), as
`knowhow_service_user`: `cross-tenant-audit.sh` sources `cross-tenant-audit.env` (both roles'
connection details, `tools/detect-cross-tenant-links.ts`'s `CROSS_TENANT_AUDIT_PG_*`/
`CROSS_TENANT_FINDINGS_DIR`/`CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL`, plus
`tools/delete-cross-tenant-links.ts`'s `CROSS_TENANT_DELETE_PG_*` for manual use — see below), then
runs `pnpm audit:cross-tenant-links`. The credential is never passed on the crontab line or visible
in `ps` output — only ever present in the sourced, `0600`, owner-only env file.

Unlike `roles/backup`'s/`roles/alerting`'s own wrapper scripts, `cross-tenant-audit.sh` does not
re-implement the healthcheck ping itself: `tools/detect-cross-tenant-links.ts`'s own `main()`
already pings `CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL` directly, only on its own `0` (clean) or `1`
(leaks flagged, but every tenant read succeeded) outcomes, never `2` (one or more tenant reads
failed — an untrustworthy run) — see that script's own header comment, "Dead-man's-switch
liveness". The wrapper's only job is sourcing the right environment into that process and logging
the run's outcome to `cross-tenant-audit.log`.

## The companion deletion script is NOT scheduled by this role

`tools/delete-cross-tenant-links.ts` is a `--confirm`-gated, explicitly-invoked remediation script
— it falls under `docs/rules/architecture.md`'s "Rule 11, one-time data migration/remediation
scripts" exception, not the "standalone recurring read-only audit scripts" exception the nightly
job above belongs to (that category explicitly excludes any write path). An operator runs it by
hand after reviewing a real findings file the nightly audit produced:

```sh
cd <knowhow_install_dir>
set -a; source <knowhow_cross_tenant_audit_dir>/cross-tenant-audit.env; set +a
pnpm delete:cross-tenant-links --input <findings-file-path>          # dry run — no mutation
pnpm delete:cross-tenant-links --input <findings-file-path> --confirm  # real deletion, backup-first
```

`cross-tenant-audit.env` carries both roles' connection details for exactly this reason — one
place an operator sources credentials from for either script.

## Induced-failure drill — required before a production rollout, not assumed from an unproven precedent

`docs/plans/plan-workstream-d.md` Phase 2's own Acceptance is explicit: neither `roles/backup` nor
`roles/alerting` has actually been exercised against a live host yet (see "Why `hosts: dogfood`"
above), so their healthcheck-ping pattern is not a battle-tested precedent to lean on as-is here.
Before cross-container resolution is enabled in a production deployment, an operator must run one
real drill against the dogfood host, mirroring `roles/alerting/README.md`'s own drill:

1. Configure a real `knowhow_cross_tenant_audit_healthcheck_ping_url` (a healthchecks.io check, or
   equivalent, with a short grace period) and apply this role.
2. Confirm the dead-man's-switch works first: wait for one clean nightly run and confirm the
   monitoring service shows a recent successful check-in.
3. **Induce a real failure to fire** — the simplest reliable way is to temporarily break
   `CROSS_TENANT_AUDIT_PG_PASSWORD` (or any other required env var) in `cross-tenant-audit.env` for
   one run, so every tenant read fails and `classifyAuditRunOutcome` returns `2`.
4. Confirm `cross-tenant-audit.log` shows the untrustworthy-run outcome and that **no** healthcheck
   ping was sent for that run.
5. Wait past the monitoring service's grace period and confirm it actually alerts (the notification
   configured on the monitoring side — email, Slack, PagerDuty, whatever channel is attached to the
   check — actually arrives). This is the step that proves the whole chain, not just this role's own
   log file.
6. Revert the induced failure and confirm the next clean run resumes pinging and the monitoring
   service clears the alert.

Record when this drill was last run and by whom somewhere durable (e.g. a note in this
deployment's own ops log) — the same "prove it, don't assume it" discipline `roles/backup`'s own
restore drill and `roles/alerting`'s own induced-failure drill already document.

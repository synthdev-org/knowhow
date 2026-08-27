# Overnight testing scenarios

Static ordered checklist consumed by `prompt.md`. One run plays exactly one
scenario, cycling through this list in order (wrapping to 1 after the last).
Each entry: what to seed, what to actually click/invoke as a real caller,
what counts as pass/fail.

1. **Wiki keyword search** — seed a scratch tenant with 2-3 short webhook
   payloads via `connectors/webhook`. In the `wiki` UI, search a term that
   only appears in one seeded document. Pass: that document's result
   appears, with a citation link that resolves back to seeded content. Fail
   on missing result, broken citation link, or a console/server error.

2. **Wiki page view** — from a search result, open a synthesized wiki page.
   Pass: Markdown body renders (no raw unrendered Markdown, no broken
   layout), citations are present and clickable, no console errors. Fail
   otherwise. (`spec-wiki.md`)

3. **Wiki answer synthesis** — ask a natural-language question in the wiki
   UI whose answer only exists across two seeded documents. Pass: a
   synthesized answer citing both. Requires `WIKI_ANSWER_SYNTHESIS_ENABLED`
   and the configured LLM reachable — if either isn't true, log a Coverage
   row of `blocked` with the reason, don't fake it. (`spec-wiki.md`,
   `spec-search.md` "Ranking model")

4. **Admin — connector health dashboard** — seed one connector into a
   quarantined/failed sync state if that's reachable through an existing
   test seam; otherwise just verify the dashboard's live view of real
   `connector_sync_state` for whatever connectors are configured. Cross-check
   the dashboard's stat tiles (the "needs attention" total and the
   pull/webhook breakdown) against the real `connector_sync_state`/webhook
   container rows — don't just confirm they render, confirm the numbers are
   right. Exercise one of the three remediation actions (retry sync, clear
   quarantine, redeliver a parked webhook event) end to end — rotate which
   one across successive runs of this scenario (check this row's Notes in
   `session-log.md` for which was exercised last) so all three get real
   coverage over time instead of the same one every time. Pass: stat tiles
   match real state, the chosen action changes real state, reflected on next
   dashboard load. (`spec-connector-health.md`)

5. **Admin — OAuth client management** — register a new OAuth client via
   the admin UI, confirm it appears in the list, revoke it, confirm it's
   gone. Pass: all three steps reflect in real state, no orphaned rows.
   (`spec-identity.md`, `spec-accounts.md`)

6. **Admin — license status** — view the tenant's current license status
   screen. Pass: displayed state (valid/warning/disabled, grace period if
   applicable) matches what `licensing/` actually computes for the seeded
   tenant — cross-check via `packages/licensing`'s read path if the UI
   value looks wrong before calling it a bug. (`spec-licensing.md`)

7. **Admin — webhook container & token management** — create a webhook
   container config and a token via the admin UI (this is also the
   provisioning step other scenarios' seeding depends on — if it's broken,
   note that it blocks scenario 1). Pass: token issuance succeeds, and a
   payload sent with it is accepted (`202`) by the receiver.
   (`spec-webhook-connector.md`)

8. **`knowhow-axi search`** — run `knowhow-axi search "<term>"` against the
   running `mcp-server/` deployment for a term matching seeded content.
   Pass: results returned, `has_more`/`content_truncated`/
   `content_full_length`/`suggested_next` metadata present per
   `spec-mcp-server.md`. Also try `--response-format toon` and confirm it
   round-trips to the same information. (`spec-knowhow-axi.md`)

9. **`knowhow-axi fetch`** — fetch a ref returned by scenario 8's search.
   Pass: full untruncated content returned, matching the seeded source.

10. **`knowhow-axi related`** — run `related` against a seeded document with
    at least one related item (e.g. two documents sharing an entity). Pass:
    a related result is returned.

11. **`knowhow-axi setup`** — run the setup subcommand. Pass: it emits a
    working MCP client config snippet referencing the actual
    `--mcp-url`/`KNOWHOW_MCP_URL` in effect for this environment.

12. **Webhook ingestion → search round-trip** — `POST` a fresh payload
    directly to `connectors/webhook`'s HTTP receiver (bypassing any UI),
    then poll wiki/CLI search until it appears or a reasonable timeout
    elapses. Pass: it appears within the scheduler's drain interval,
    without polling forever — treat "never appears" as a fail, not a hang.
    (`spec-webhook-connector.md`)

13. **Reconciliation conflict flag** — seed two same-subject facts with no
    explicit ordering between them (conflicting values for one fact). Pass:
    a `conflictFlag` annotation surfaces on the relevant `wiki`/
    `knowhow_search`/`knowhow-axi search` result. If nothing currently
    triggers the sweep on demand outside its weekly schedule, log that gap
    as an Open issue (don't invent a new trigger mid-scenario) and mark
    `blocked`. (`spec-reconciliation.md`)

14. **Accounts — invitation flow** — as an admin, invite a new member by
    email; accept the invitation as that member (or verify the acceptance
    link/flow works as far as it can without real email delivery in dev).
    Pass: invited user gets member-level (not admin-level) access.
    (`spec-accounts.md`)

15. **SSO login** (best-effort) — if a stub/test IdP is already configured
    for dev, exercise admin-configured OIDC login end to end. If no such
    fixture exists in this environment, log a Coverage row of `blocked`
    with "no dev IdP fixture" rather than attempting to stand one up
    mid-scenario — that's a separate piece of setup work, not a bug fix.
    (`spec-sso.md`)

16. **Admin — member lifecycle (role change, removal, last-admin invariant)**
    — using the roster from scenario 14 (or seeding a fresh admin + member
    pair if that scenario hasn't run yet), exercise the `MembersScreen`
    actions the invitation-flow scenario doesn't reach: change a member's
    role to admin and back via the UI, confirming the roster reflects it
    each time; then attempt to remove or demote the tenant's *last*
    remaining admin — this must be rejected with a clear, user-facing error
    (the `LastAdminError` invariant enforced atomically in
    `change-role.ts`/`remove-member.ts`'s `UserRepository.updateRole`/
    `updateStatus` calls), not a raw 500 or a silent no-op. Then remove an
    actual non-last-admin member and confirm their session is invalidated
    (they can no longer authenticate), and revoke a still-pending invitation
    and confirm it can no longer be accepted. Pass: role changes, the
    member removal, and the invitation revocation all reflect correctly in
    real state, and the last-admin case is specifically rejected rather than
    silently succeeding or 500ing. (`spec-accounts.md` "last admin"
    invariant)

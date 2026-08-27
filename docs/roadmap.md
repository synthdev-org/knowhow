# Roadmap

Tracks candidate features that are not yet specced/planned, so backlog knowledge doesn't only
live in conversation history. This is **not** normative — nothing here is decided until it gets
its own PRD (`docs/specs/spec-*.md`) and, once accepted, a delivery plan (`docs/plans/plan-*.md`)
following this repo's usual spec → plan → implement workflow. Entries move out of this file (to
"Shipped") once their spec is decided and the work lands, matching the convention `spec-*.md`
files already use for tracking amendments.

## How to use this file

- Before starting new feature work, check here first for whether it's already tracked, and check
  `docs/documentation_index.md`'s "System overview" for current implementation status — this file
  records *intent*, that one records *fact*.
- Adding an item: one row, with the spec/doc where it was originally deferred and why. Don't
  invent detail beyond what that source already says — this is a tracking list, not a PRD.
- Promoting an item: when the user decides to build something here, write its PRD with
  `/prd-create`, review it, then plan it with `/plan-create`. Move the row to "Shipped" once the
  plan's work lands and update this file's date.
- No priority ranking is implied by row order within a section — nothing here has been
  prioritized against anything else yet.

## Doc debt (resolved 2026-08-10)

As of 2026-08-10, `docs/documentation_index.md` was stale relative to `main`: `spec-connector-
health.md` was missing from both its tables, and `plan-deliver-connector-health.md`/
`plan-context-intelligence.md` were still marked **Status: Proposed** and still present under
`docs/plans/`, even though both were fully implemented (commits `5b7f7eba`, `e673d2a6`). Fixed
same-day: `spec-connector-health.md`'s own status header updated to "Decided, implemented"; both
tables and the "System overview" paragraph in `documentation_index.md` updated; `CLAUDE.md`
gained the missing `spec-connector-health.md` bullet; both completed plan docs deleted, matching
the pattern already set by `plan-management-plane.md`/`plan-deliver-licensing.md`/
`plan-deliver-webhook-connector.md`.

## Deferred feature backlog

Every row below was explicitly deferred (not merely unmentioned) by an existing spec's
Non-goals/Open-questions section — none has a PRD yet.

| Feature | Deferred in | Note |
|---|---|---|
| Billing/control-plane integration for licensing | `spec-licensing.md` Non-goals | The internal-admin-CLI half now has its own PRD/plan (`spec-licensing-billing-integration.md`, `plan-finalized-licensing.md`, not yet implemented) — a manual v1 caller for `setLapsed`/`clear`, no billing provider involved. Paddle is now the decided provider for the automated half; `spec-modules.md`'s "Amendments (2026-08-18, reserving `billing/` ahead of its own PRD)" reserves that future module's boundary, but the Paddle integration itself (event mapping, checkout-time tenant linkage) has no PRD yet. |
| ColBERT v2 / PLAID late-interaction retrieval | `spec-indexing.md` Non-goals | Per-token multi-vector alternative to the current single-vector embedding approach; noted as a possible future direction, not evaluated for v1. Its stated prerequisite, cross-encoder reranking, shipped default-on 2026-08-13 (`plan-cross-encoder-reranking.md`) with a neutral precision@10/MRR result on the golden-set fixture used — not the "demonstrably underperforms" spec-indexing.md's gating language requires, so ColBERT/PLAID stays deferred pending that showing on a larger/real corpus. |

## Shipped

| Feature | Landed | Spec |
|---|---|---|
| OAuth/SSO for human login | 2026-08-11 | `docs/specs/spec-sso.md` |
| Webhook batch payloads (array bodies) | 2026-08-12 | `spec-webhook-connector.md`; `docs/plans/plan-webhook-completion.md` Phase 1 |
| Webhook HMAC signature verification | 2026-08-12 | `spec-webhook-connector.md`; `docs/plans/plan-webhook-completion.md` Phase 2 |
| Webhook manifest reconciliation | 2026-08-12 | `spec-webhook-connector.md`; `docs/plans/plan-webhook-completion.md` Phases 3-4 |
| Wiki page-synthesis / synthesized-answer experience | 2026-08-12 | `spec-wiki.md`; `spec-search.md`; `docs/plans/plan-complete-wiki.md` Phases 1-3 |
| Wiki export adapters (Confluence) | 2026-08-12 | `spec-wiki.md`; `docs/plans/plan-complete-wiki.md` Phases 4-6 |
| Cross-encoder re-ranking (search stage 4.5) | 2026-08-13 | `spec-indexing.md`; `spec-search.md`; `spec-modules.md`; `docs/plans/plan-cross-encoder-reranking.md` |
| OAuth/OIDC adapter for machine credentials | 2026-08-14 | `docs/specs/spec-oidc-machine-credentials.md`; `docs/plans/plan-oidc-machine-credentials.md` |
| Separate `knowhow-axi` CLI (literal AXI adoption) | 2026-08-18 | `docs/specs/spec-knowhow-axi.md`; `docs/plans/plan-deliver-axi-cli.md` |

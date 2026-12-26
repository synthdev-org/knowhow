# Changelog

Customer-facing changes to self-hosted and managed `knowhow` releases. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/); dates are the date a change first shipped.

## Unreleased

### Everything is free

- There are no paid features, tiers, trials or license keys. There is one image, and every
  feature, including the LLM usage dashboard, is available without a signup.
- License tokens are no longer used and `LICENSING_*` variables are ignored; you can delete them.
  The admin License screen and `GET /api/accounts/license` are gone, and new accounts no longer
  get a trial.
- The `LICENSE` file still applies: a company with 50 or more employees, or £5M or more annual
  revenue, needs a separate commercial license.
- Single sign-on (OIDC login) is not part of this repository. It is an optional enterprise plugin
  loaded through `KNOWHOW_SSO_PLUGIN` (with `KNOWHOW_SSO_REDIRECT_BASE_URL`). Without it, sign-in is by
  password. The `ACCOUNTS_SSO_ENABLED`, `ACCOUNTS_OIDC_*` variables are ignored. Existing
  `accounts.oidc_*` tables stay in the database, unused.

### The landing page is no longer part of the image

- `/` now redirects to `/admin/`. The agent skill stays at `/skills/knowhow/SKILL.md`.
- `MARKETING_HTTP_PORT` and `MARKETING_STATIC_DIR` are gone. The port is `SKILLS_HTTP_PORT`
  (default 3620).

### Indexing: skip unchanged documents (`INDEXING_SKIP_UNCHANGED=true`, off by default)

- A re-delivered, unchanged document of any format (including `code`) is now only marked as seen
  (`updated_at`): no LLM calls, no embedding, no rewrite. New metric decisions on
  `indexing_dedup_total`: `unchanged_skip` and `write_touch_missed`.
- Unset the variable and restart to write every delivery again. No schema change.

### Indexing: a deploy no longer re-processes unchanged documents (ingest dedup)

- The image build id is no longer part of the ingest fingerprint, and the image no longer contains
  `dist/bundle/build-id`. After a change that should re-process everything (chat model, prompts,
  chunker code, parser or grammar upgrade), bump `INDEXING_DEDUP_SALT`.
- In shadow mode, `code` documents and documents with graph entities are now stamped and counted
  like any other. The `ineligible_code` metric label is gone.
- **Upgrade cost if shadow mode is on:** stored stamps no longer match, so each document is counted
  once as `write_fingerprint_changed`, or `write_fingerprint_null` if it had no stamp (`code`, graph
  entities).

### Indexing: per-container LLM policy (turn off LLM use for one project)

- **Upgrade cost:** the container key is now part of the ingest fingerprint, so the first sync after
  upgrading re-chunks and re-enriches every previously indexed document once (LLM calls for the whole
  corpus). Re-enabling enrichment for a container or the tenant default does the same for its documents.
- **What changed:** an admin can now keep a single connector container (a code repo, Confluence
  space, Slack channel, GitHub repo or webhook container) away from every indexing-time LLM call.
  New "Indexing policy" admin screen, a tenant-wide default, and per-container switches for
  enrichment (master), propositions (Layer 2) and entity graph (Layer 4). When a container is off,
  its text is not sent to a model for chunk enrichment, propositions or entity extraction, and it is
  excluded from RAPTOR summaries, community summaries and conflict judging. Search over it still
  works (raw content is embedded). Static code-structure analysis makes no LLM calls and keeps
  running. Four new migrations (0021-0024, additive) and a new metric
  `indexing_llm_skipped_total{layer,reason}`.
- **Wiki answers and pages:** the wiki "Ask" answer and AI-written wiki pages (behind
  `WIKI_ANSWER_SYNTHESIS_ENABLED`) now leave a flagged container's text out of the model prompt. If every
  retrieved source is flagged they return "restricted from AI processing" instead of calling the model.
  Search results carry a new optional `llmEnrichment` flag, wiki search JSON includes it, and the metric
  `search_answer_synthesis_total` has a new outcome `excluded_by_policy`. An unknown flag is treated as
  flagged. The policy covers every model call path that the code and its guard test list; it is not an
  absolute guarantee.
- **Still not covered:** data derived before the policy was turned off (summaries, propositions,
  entities, Confluence exports) is not purged; documents and entities indexed before migrations
  0023/0024 need a re-sync of the container; a container key that does not match exactly falls back to
  the tenant default; wiki sidebar and page titles built from flagged content stay visible to readers
  (never sent to a model); the model provider choice is a separate setting; rolling back to an older
  version ignores every policy.
- **Impact if you do nothing:** none. The tenant default is "on", so behaviour is unchanged until
  you set a policy. Documents indexed before this release are not matched to any policy; after
  setting a policy on an already-indexed container, run a full re-sync. Existing derived data is not
  purged when a policy is turned off.
- **Behaviour change:** if the policy store cannot be read during ingest, the document is now
  indexed with LLM enrichment off (fail closed) instead of on, and is repaired on its next ingest.
  A sustained non-zero `reason=fail_closed` rate on the new metric means the store is unreadable.
- **Upgrade note:** pause affected connectors (`enabled: false`) during the rollout so an old
  instance cannot index them without the policy check, then re-enable them.
- **Rollback:** rolling the code back makes every container LLM-eligible again regardless of
  policy rows. Pause connectors before rolling back. The tables can stay.

### Indexing: shadow-mode ingest dedup measurement (off by default)

- **What changed:** new opt-in setting `INDEXING_SKIP_UNCHANGED=shadow` records, per delivery, whether
  an unchanged re-delivery of a non-`code` document could have skipped enrichment and embedding. It
  never skips: every document is written exactly as before. A new nullable column
  `documents.ingest_fingerprint` (migration 0020) holds the stamp, and `INDEXING_DEDUP_SALT` folds an
  operator string into it. New metrics: `indexing_dedup_total`, `indexing_dedup_content_bytes_total`,
  `indexing_dedup_lookup_seconds`.
- **Impact if you do nothing:** none visible. The setting is unset by default; the migration adds one
  nullable column (brief lock, 5s timeout).
- **Trade-offs when enabled:** one extra primary-key read per delivery.
- **Rollback:** unset the setting and restart.

### Search: pagination cursors with non-finite vectors are rejected

- **What changed:** a pagination cursor whose embedded vector contains NaN or Infinity is now
  rejected as an invalid cursor instead of being passed to the database.
- **Impact if you do nothing:** none for cursors the server issued.

### Search: optional multi-query expansion (off by default)

- **What changed:** new opt-in setting `SEARCH_MULTI_QUERY=<1-3>` retrieves with up to that many
  extra paraphrases of the query (generated in the same LLM call as the existing rewrite) and merges
  the results before ranking. `SEARCH_MULTI_QUERY_CONTINUATION_MAX` caps the arms on later pages
  while rolling the setting back (set `SEARCH_MULTI_QUERY=0` plus `..._CONTINUATION_MAX=<previous N>`
  for one cursor lifetime, then unset it; lowering the cap rejects in-flight cursors). The
  `SEARCH_INFER_CONTEXT` compose-allowlist line is pending owner decision D11. New metrics: `search_query_arms`, `search_query_arms_dropped_total{reason=embed|retrieval}`, `search_rewrite_yield_total{result}`, `search_route_classified_total{route}`; `search_query_outcome_total` gains a `route` label.
- **Impact if you do nothing:** none. The setting is unset by default. No default changed, and the Phase 4/7 verdict measurements were not run (awaiting the owner's D9 decision).
- **Trade-offs when enabled:** each extra arm is another dense retrieval, so it multiplies that
  cost; it is rejected at startup together with `INDEXING_HYBRID_RETRIEVAL=true`, and logs a warning
  without `INDEXING_HNSW_*` set. Page-2 cursors grow with the rewrite texts.
- **Rollback:** unset the setting and restart; flip all replicas together (an older replica rejects
  the longer cursor as malformed).

### Search: optional adaptive query routing (off by default)

- **What changed:** new opt-in setting `SEARCH_ADAPTIVE_ROUTING=true`. Short keyword-style lookup
  queries skip the LLM rewrite step and retrieve from a smaller candidate pool, which cuts their
  latency and LLM cost. Other queries behave exactly as before. A new metric,
  `search_route_query_duration_ms{route}`, reports latency by route.
- **Impact if you do nothing:** none. The setting is unset by default. No default changed, and the Phase 4/7 verdict measurements were not run (awaiting the owner's D9 decision).
- **Trade-offs when enabled:** lookup queries reach fewer result pages (about 20 candidates for
  `limit` 10), and query-context inference (`SEARCH_INFER_CONTEXT`) is not applied to them.
- **Rollback:** unset the setting and restart. In-flight paginated sessions keep their original
  pool because the route is carried on the cursor.

### Search: optional HNSW tuning for the dense retrieval arm (off by default)

- **What changed:** two new opt-in settings, `INDEXING_HNSW_EF_SEARCH` and
  `INDEXING_HNSW_ITERATIVE_SCAN`, let operators route the dense vector lookup through the HNSW
  index (measured ~2 s down to tens of ms at 500,000 chunks). `INDEXING_HNSW_ITERATIVE_SCAN` is
  what selects the index-ordered statement; `INDEXING_HNSW_EF_SEARCH` alone only tunes
  `hnsw.ef_search` on the existing statement. Two new metrics,
  `indexing_dense_arm_duration_ms` and `indexing_dense_arm_short_total`, report that arm.
- **Impact if you do nothing:** none. Both settings are unset by default and search behaves as
  before. Approximate retrieval can lower recall, so we do not recommend enabling it until recall
  on your own data has been checked.
- **Rollback:** unset the settings and restart. See `docs/ops/hosting.md`, section 9.

### Self-hosted: license enforcement is now active

**This is the first self-hosted image build that requires a license token.** If you're upgrading
an existing self-hosted deployment to this version (or later), read this before you upgrade.

- **What changed:** every self-hosted instance now validates a signed license token at startup
  and on a recurring background check. This was previously unenforced.
- **What happens on your first boot of this version:** if no license token is configured yet
  (`LICENSING_LICENSE_TOKEN` or `LICENSING_LICENSE_FILE_PATH`), the instance starts a **30-day
  warning countdown** from the moment it first boots without one. During those 30 days the
  instance keeps working normally and shows an in-product warning banner. After 30 days with no
  valid token installed, the instance moves to a disabled state: `knowhow_search`/`knowhow_fetch`/
  `knowhow_related` (the MCP tools) and the wiki UI start refusing requests until a valid token is
  installed. **Nothing else is affected** — ingestion, connectors, and existing indexed data are
  never touched by license state, in any state.
- **The countdown survives restarts.** It's a persisted, database-backed timestamp keyed to when
  the absence of a token was first observed, not a fresh 30 days on every restart.
- **What to do:** obtain a license token from your account contact and configure it via
  `LICENSING_LICENSE_TOKEN` (or `LICENSING_LICENSE_FILE_PATH` to point at a file) before the
  30-day window closes. If you already have a token configured, this change has no effect on you
  beyond the new enforcement being active.
- **Build variants:** self-hosted images are now built and published as a distinct variant from
  the managed-hosting image, under a structurally distinct tag/repository — self-hosted images
  never contain the managed-hosting tenant-lookup code path at all (not merely disabled by
  configuration).

See `docs/specs/spec-licensing.md` for the full entitlement model.

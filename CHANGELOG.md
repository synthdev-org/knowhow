# Changelog

Customer-facing changes to self-hosted and managed `knowhow` releases. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/); dates are the date a change first shipped.

## Unreleased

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

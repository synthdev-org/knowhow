# Changelog

Customer-facing changes to self-hosted and managed `knowhow` releases. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/); dates are the date a change first shipped.

## Unreleased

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

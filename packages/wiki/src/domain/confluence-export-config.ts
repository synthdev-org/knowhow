// ConfluenceExportConfig — plain data only (architecture rule 4), plus its
// two ports (architecture rule 3): `ConfluenceExportConfigAdmin` (primary/
// driving — the door `accounts/app`'s thin wrappers call through, mirrors
// connectors/webhook/domain/webhook-container-admin.ts's `WebhookContainerAdmin`)
// and `ConfluenceExportConfigStore` (secondary/driven — this module's own
// `adapters/postgres/pg-confluence-export-config-store.ts` implements it
// against the real `wiki.confluence_export_config` table, rule 11: no other
// module reads or writes this table). Kept in one file, unlike webhook's
// three-file split, per docs/plans/plan-complete-wiki.md Phase 4's own file
// list — this port pair is small enough not to earn webhook's extra split.
//
// Singleton-per-tenant shape (migrations/0006_create_confluence_export_config.sql:
// `tenant_id UUID PRIMARY KEY`) — closer to accounts/'s own `OidcConfig`/
// `OidcConfigRepository` (packages/accounts/src/domain/oidc-config*.ts) than
// to `WebhookContainer`'s per-id, many-rows-per-tenant shape: `create`
// inserts the tenant's one row (rejecting a second with
// `ConfluenceExportConfigAlreadyExistsError`, the same unique-violation
// mapping `OidcConfigRepository.insert`'s own doc comment documents),
// `update`/`disable` operate on that one row identified by `tenantId` alone
// (no separate `id` field, unlike `WebhookContainerAdmin`'s per-container
// methods).
//
// api_token_ciphertext is NOT NULL on the table (migration's own header
// comment) — a config row is never meaningfully "configured with no
// credential" the way a webhook container can meaningfully have no signing
// secret. This shapes `create`'s `apiToken` as REQUIRED (never optional,
// unlike `CreateWebhookContainerInput.signingSecret`) and shapes what
// `update`'s `clearApiToken: true` can actually do — see that field's own
// doc comment below.

/** `'active'` is the resulting state Confluence exports actually run
 *  against (a later phase's concern); `'disabled'` is the admin-facing pause
 *  switch AND the forced state whenever `clearApiToken: true` runs (see
 *  `UpdateConfluenceExportConfigInput.clearApiToken`'s own doc comment). */
export type ConfluenceExportConfigStatus = "active" | "disabled";

/** Minimal injectable clock (rule-testing rule 6 — no non-deterministic time
 *  reads inside logic under test). Shared by `RunConfluenceExport` (Phase 5's
 *  lease claim) and `UpdateConfluenceExportConfig` (Phase 5's destination-
 *  change lease check) — both time-sensitive `wiki/app` use cases touching
 *  this table's `export_claimed_at` lease, so one shared shape here avoids
 *  two independent same-module copies drifting apart. Mirrors
 *  `connectors/runtime`'s own `deps.clock.now()` convention
 *  (deliver-push-events.ts) — an independent copy, not an import, since
 *  wiki/ has no edge to connectors-runtime. */
export interface Clock {
  now(): Date;
}

export const DEFAULT_CLOCK: Clock = { now: () => new Date() };

export interface ConfluenceExportConfig {
  readonly tenantId: string;
  readonly baseUrl: string;
  readonly spaceKey: string;
  readonly rootPageId: string;
  /** Reversibly AES-256-GCM encrypted (`ConfluenceExportCredentialCipher`),
   *  never hashed — same shape as `WebhookContainer.signingSecretCiphertext`,
   *  except this column is NEVER `null` (see this file's header comment). A
   *  later phase's `ConfluenceWriteClient` (docs/plans/plan-complete-wiki.md
   *  Phase 5) is the one place this ever gets decrypted; no use case built in
   *  THIS phase calls `.decrypt()` on it. Read paths that cross into
   *  `accounts/`/HTTP must never surface this field itself — only
   *  `hasApiToken: boolean`, computed by the transport boundary (mirrors
   *  `toWebhookContainerDto`'s `hasSigningSecret` convention exactly). */
  readonly apiTokenCiphertext: Buffer;
  readonly status: ConfluenceExportConfigStatus;
  /** Written by a later phase's export run, never by `create`/`update`/
   *  `disable` — `null` until the first export attempt for this tenant. */
  readonly lastExportAt: string | null;
  /** The last export attempt's error, if it failed — `null` on a successful
   *  last attempt or before any attempt has run. */
  readonly lastExportError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Plain DTO in (architecture rule 10). `apiToken` is REQUIRED — see this
 *  file's header comment for why `create` cannot leave the NOT NULL
 *  `api_token_ciphertext` column unset the way `CreateWebhookContainerInput.
 *  signingSecret` can leave its own (nullable) column unset. A freshly
 *  created config starts `'active'` (a valid credential was just supplied);
 *  `disable()` is the only way to pause it afterward. */
export interface CreateConfluenceExportConfigInput {
  readonly tenantId: string;
  readonly baseUrl: string;
  readonly spaceKey: string;
  readonly rootPageId: string;
  /** Plaintext, write-only-write-only-in (mirrors `CreateWebhookContainerInput
   *  .signingSecret`'s own "crosses this cross-module port as plaintext"
   *  convention) — `CreateConfluenceExportConfig` (app/) is where it gets
   *  encrypted, via the injected `ConfluenceExportCredentialCipher`, before
   *  ever reaching `ConfluenceExportConfigStore`. Write-time-validated
   *  (>= 16 characters) by `validateConfluenceExportConfigFields`. */
  readonly apiToken: string;
}

/**
 * A full replacement of every mutable field EXCEPT `apiToken`/`status`
 * (mirrors `WebhookContainerAdmin.update`'s "never a partial patch"
 * convention for `baseUrl`/`spaceKey`/`rootPageId`) — `apiToken`/the
 * resulting `status` instead follow the explicit three-way convention
 * `UpdateOidcConfigInput.ssoEnforced`/`UpdateWebhookContainerInput.
 * signingSecret` both already established for an optional secret-shaped
 * field on an otherwise full-replacement input:
 *
 * - both `apiToken` and `clearApiToken` omitted → leave the existing
 *   credential AND `status` unchanged;
 * - `apiToken` provided (rotating) → re-encrypt and store it, and the
 *   resulting row's `status` becomes `'active'` (a fresh, presumably-valid
 *   credential was just supplied — the same "resulting state" reasoning
 *   `UpdateWebhookContainer`'s `hasResultingSigningSecret` already applies,
 *   just inverted: there this determines a DERIVED field, here it determines
 *   `status` directly, since unlike webhook's optional secret, THIS table's
 *   credential is never meaningfully absent — see this file's header
 *   comment);
 * - `clearApiToken: true` (wins over a simultaneously-supplied `apiToken`,
 *   same precedence `clearSigningSecret` already has) → the resulting row's
 *   `status` is forced to `'disabled'`. The `api_token_ciphertext` column
 *   itself is NOT nulled (it is NOT NULL — migration's own header comment):
 *   whatever ciphertext bytes are already stored are left in place but
 *   unused by any export run while `status` stays `'disabled'` — "clear"
 *   here means "stop using this token," not "erase it from the row."
 */
export interface UpdateConfluenceExportConfigInput {
  readonly tenantId: string;
  readonly baseUrl: string;
  readonly spaceKey: string;
  readonly rootPageId: string;
  readonly apiToken?: string;
  readonly clearApiToken?: boolean;
}

export interface DisableConfluenceExportConfigInput {
  readonly tenantId: string;
}

export interface ConfluenceExportConfigAdmin {
  create(input: CreateConfluenceExportConfigInput): Promise<ConfluenceExportConfig>;
  update(input: UpdateConfluenceExportConfigInput): Promise<ConfluenceExportConfig>;
  /** The pause switch — sets `status = 'disabled'`. Idempotent: disabling an
   *  already-disabled config succeeds silently (architecture rule 12 — port
   *  mutations must be safe to retry), same contract as
   *  `WebhookContainerAdmin.disable`. Throws
   *  {@link ConfluenceExportConfigNotFoundError} if the tenant has no config
   *  row yet — unlike webhook's per-id `disable` (idempotent across repeat
   *  disables of the SAME row, `404` only on a never-existed id), there is
   *  exactly one row per tenant here, so "no row at all" is the one case
   *  this cannot treat as a no-op — same distinction
   *  `OidcConfigRepository.disable`'s own doc comment draws for the
   *  identical singleton-per-tenant shape. */
  disable(input: DisableConfluenceExportConfigInput): Promise<void>;
}

/** `ConfluenceExportConfigStore.insert`'s own input shape — carries the
 *  already-encrypted `apiTokenCiphertext`, never plaintext (mirrors
 *  `CreateWebhookContainerRecord`'s split from `CreateWebhookContainerInput`
 *  — see that file's own header comment). */
export interface InsertConfluenceExportConfigRecord {
  readonly tenantId: string;
  readonly baseUrl: string;
  readonly spaceKey: string;
  readonly rootPageId: string;
  readonly apiTokenCiphertext: Buffer;
}

/** `ConfluenceExportConfigStore.update`'s own input shape. `apiTokenCiphertext`
 *  is `undefined` to mean "leave the stored ciphertext unchanged" (mirrors
 *  `UpdateOidcConfigRecord.ssoEnforced`'s own `COALESCE`-backed "omit to
 *  leave unchanged" contract) — the STORE, not the app layer, is what
 *  resolves this via `COALESCE` in SQL, since it is the one place that can
 *  do so without a separate read. `status` is always explicit and always
 *  written (never `COALESCE`d) — `UpdateConfluenceExportConfig` (app/)
 *  always resolves the correct resulting `status` itself before calling
 *  this method, per `UpdateConfluenceExportConfigInput`'s own doc comment. */
export interface UpdateConfluenceExportConfigRecord {
  readonly tenantId: string;
  readonly baseUrl: string;
  readonly spaceKey: string;
  readonly rootPageId: string;
  readonly status: ConfluenceExportConfigStatus;
  readonly apiTokenCiphertext?: Buffer;
}

export interface ConfluenceExportConfigStore {
  /** Throws {@link ConfluenceExportConfigAlreadyExistsError} on the
   *  `tenant_id` primary-key violation — mirrors
   *  `OidcConfigRepository.insert`'s identical unique-violation mapping for
   *  the identical singleton-per-tenant shape. */
  insert(input: InsertConfluenceExportConfigRecord): Promise<ConfluenceExportConfig>;

  /** Throws {@link ConfluenceExportConfigNotFoundError} if the tenant has no
   *  row yet (`update` never creates one — that is `insert`'s job, mirrors
   *  `OidcConfigRepository.update`'s identical contract). */
  update(input: UpdateConfluenceExportConfigRecord): Promise<ConfluenceExportConfig>;

  /** Sets `status = 'disabled'` for the tenant's row. Throws
   *  {@link ConfluenceExportConfigNotFoundError} if the tenant has no row —
   *  see `ConfluenceExportConfigAdmin.disable`'s own doc comment for why
   *  this is the one exception to idempotent-across-a-miss. */
  disable(tenantId: string): Promise<void>;

  findByTenantId(tenantId: string): Promise<ConfluenceExportConfig | null>;

  /**
   * Every tenant currently `status = 'active'`, across ALL tenants at
   * once — the Confluence export scheduler's own per-tick candidate-set
   * lookup (`ConfluenceExportScheduler`'s `listActiveTenantIds` option,
   * adapters/scheduler/confluence-export-scheduler.ts). A genuinely bulk
   * cross-tenant read, NOT a loop over `findByTenantId` per tenant — the
   * whole point of this method existing is to collapse what used to be an
   * N+1 (one `TenantLister.listCreatedBefore` cross-tenant enumeration
   * plus one sequential per-tenant `findByTenantId` round trip EACH) into
   * one indexed `WHERE status = 'active'` query. Unlike every other method
   * on this interface, this one is NOT tenant-scoped — there is no single
   * `tenantId` to resolve/route by `db_target`, so
   * `PgConfluenceExportConfigStore`'s implementation deliberately does not
   * go through `withTenantScopedConnection` the way `findByTenantId` does;
   * see that adapter's own doc comment on this method for how it stays
   * safe under this table's `FORCE ROW LEVEL SECURITY` all the same.
   */
  listActiveTenantIds(): Promise<readonly string[]>;

  /**
   * Atomic compare-and-swap claim of the tenant's export lease
   * (docs/plans/plan-complete-wiki.md Phase 5's concurrency guard — see
   * `app/run-confluence-export.ts`'s own header comment for the full
   * reasoning). Implemented as `UPDATE ... SET export_claimed_at = $claimedAt
   * WHERE tenant_id = $tenantId AND status = 'active' AND (export_claimed_at
   * IS NULL OR export_claimed_at < $claimedAt - $leaseDurationMs) RETURNING
   * ...` — only a currently-`active` row whose lease is unheld or expired is
   * claimed. Returns `null` when the tenant has no config row, the config
   * isn't `active`, or another caller's lease is still unexpired;
   * `RunConfluenceExport` deliberately collapses all three "cannot start"
   * reasons into one `already_running` outcome (see that file's own doc
   * comment) rather than distinguishing them here — an operator investigating
   * "why didn't this run" can already see the config's `status` directly via
   * the Phase 4 admin screen. `claimedAt` is the caller-generated timestamp
   * (ISO 8601) written into `export_claimed_at` on success — the caller MUST
   * remember this EXACT string and pass it back to {@link releaseExportLease}
   * unchanged (the fencing token — see that method's own doc comment).
   */
  claimExportLease(tenantId: string, claimedAt: string, leaseDurationMs: number): Promise<ConfluenceExportConfig | null>;

  /**
   * Compare-and-swap release — clears `export_claimed_at` ONLY if it still
   * equals `claimedAt` (the exact value THIS caller's own
   * {@link claimExportLease} call captured), via `UPDATE ... SET
   * export_claimed_at = NULL WHERE tenant_id = $tenantId AND
   * export_claimed_at = $claimedAt`. A caller whose lease already expired and
   * was reclaimed by someone else (the `WHERE` matches zero rows) silently
   * releases nothing, rather than clobbering the new claimant's active lease
   * — the fencing-token half of the claim/release pair (docs/plans/
   * plan-complete-wiki.md Phase 5, a `plan-review` blocking finding, pass 3:
   * an earlier, unconditional release could wipe a second, legitimately
   * active claimant's lease).
   */
  releaseExportLease(tenantId: string, claimedAt: string): Promise<void>;

  /**
   * True iff the tenant's export lease is currently held and unexpired as of
   * `asOf` — `UpdateConfluenceExportConfig`'s own destination-change guard
   * (docs/plans/plan-complete-wiki.md Phase 5's "Sequencing note" + a
   * `plan-review` blocking finding, pass 3: changing `baseUrl`/`spaceKey`/
   * `rootPageId` while a run is in flight could delete page-map rows that
   * run is still writing to). A plain read, not a CAS claim — this is a
   * precondition check before a SEPARATE write (the config update itself),
   * not a claim of its own; a lease claimed in the narrow window between this
   * check and that write is a disclosed, bounded residual risk, the same
   * "bounded, not eliminated" treatment this plan's other edge cases accept.
   */
  hasActiveLease(tenantId: string, asOf: string, leaseDurationMs: number): Promise<boolean>;

  /**
   * Writes back the tenant's last export attempt's outcome —
   * `RunConfluenceExport`'s own completion step (docs/plans/
   * plan-complete-wiki.md Phase 5: "writes last_export_at/last_export_error
   * ... back onto the tenant's confluence_export_config row"). `lastExportAt`
   * is always written (a freshness signal regardless of outcome);
   * `lastExportError` is `null` on a fully clean run, the first failure's
   * message otherwise (every failure, not only the first, is still visible
   * via this phase's OTel counter — see that file's own doc comment). Never
   * touches `export_claimed_at`, `status`, or any other column.
   */
  recordExportResult(tenantId: string, lastExportAt: string, lastExportError: string | null): Promise<void>;
}

/**
 * Default export-lease duration (docs/plans/plan-complete-wiki.md Phase 5's
 * concurrency guard). Deliberately generous — "comfortably above
 * CONFLUENCE_EXPORT_REQUEST_TIMEOUT_MS × expected node count" (that phase's
 * own wording) PLUS each node's own separately-unbounded `WikiContent.getPage`
 * live-synthesis call (not covered by the Confluence request timeout at
 * all) — so a run that is merely slow, not crashed, is unlikely to have its
 * lease reclaimed out from under it; a run that DOES exceed it stays a rare,
 * disclosed residual risk (the plan's own "bounded, not eliminated" framing)
 * rather than a routine occurrence. No `WIKI_CONFLUENCE_EXPORT_*` env var is
 * named for this in Phase 5 (composition-root config wiring is Phase 6's own
 * deliverable) — both `RunConfluenceExport` and `UpdateConfluenceExportConfig`
 * accept an optional override so a later phase can wire the SAME configured
 * value into both without them silently drifting apart.
 */
export const DEFAULT_EXPORT_LEASE_DURATION_MS = 30 * 60 * 1000;

/**
 * True iff a lease claimed at `exportClaimedAt` is still unexpired as of
 * `now`, given `leaseDurationMs`. Pure, no I/O — the one place this "is a
 * claim still live" predicate is computed, shared by
 * `PgConfluenceExportConfigStore.hasActiveLease` (a plain read, this
 * function decides "active or not" over the fetched value) and mirrored
 * directly in `claimExportLease`'s own SQL `WHERE` clause (the atomic claim
 * cannot delegate to a JS predicate mid-statement, so that SQL encodes the
 * identical rule independently — see this file's own header comment on the
 * store port).
 */
export function isExportLeaseActive(exportClaimedAt: string | null, now: Date, leaseDurationMs: number): boolean {
  if (exportClaimedAt === null) {
    return false;
  }
  // `<=`, not `<`: `claimExportLease`'s own SQL only reclaims a lease once
  // `export_claimed_at < claimedAt - leaseDurationMs` (elapsed strictly
  // GREATER than leaseDurationMs) — so at elapsed === leaseDurationMs
  // exactly, the SQL still refuses to reclaim it (treats it as active). This
  // predicate must agree at that exact boundary, or `hasActiveLease` can
  // report "not active" for a lease `claimExportLease` still considers held.
  return now.getTime() - new Date(exportClaimedAt).getTime() <= leaseDurationMs;
}

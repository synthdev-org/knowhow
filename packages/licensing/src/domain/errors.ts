// Typed domain errors (architecture rule 12 — port/use-case failures are
// handled explicitly, never as raw/opaque errors). Mirrors
// packages/accounts/src/domain/errors.ts's pattern: plain `extends Error`
// with a fixed `name` so callers/tests can discriminate via `instanceof`.

/**
 * Thrown by `PostgresTenantLicenseStore.read` when the Postgres session's
 * `app.tenant_id` setting is missing or does not match the requested
 * `tenantId` (spec-licensing.md Decision 4, 2026-08-04 amendment: "a missing
 * tenant-context session variable is now a hard error, not a silent 'no
 * rows'"). `ManagedTenantSource` treats this specific error as a config bug
 * that must always surface (never absorbed by the stale-on-error cache,
 * unlike an ordinary connectivity failure — see Decision 4's
 * `LICENSING_STATUS_STALE_ON_ERROR_MS` amendment) and propagates it, which
 * both query-time gates (mcp-server/, wiki/adapters/http) treat the same as
 * `disabled` (§8.3's fourth branch).
 */
function formatSettingValue(actualSetting: string | null): string {
  return actualSetting === null ? "unset" : `"${actualSetting}"`;
}

export class RlsTenantMismatchError extends Error {
  constructor(
    readonly expectedTenantId: string,
    readonly actualSetting: string | null,
  ) {
    super(`licensing.tenant_state read for tenant ${expectedTenantId}, but session app.tenant_id was ${formatSettingValue(actualSetting)}`);
    this.name = "RlsTenantMismatchError";
  }
}

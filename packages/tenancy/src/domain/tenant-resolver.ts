// Freeze-#1 contract (docs/plans/plan-phase-1.md "1. tenancy/"; canonical
// register: docs/plans/plan-seams.md). Owned here per architecture rule 3
// ("ports are interfaces owned by the domain, not the adapter") — the
// Postgres adapter in ../adapters/postgres implements this interface, it
// does not define it.
//
// Naming convention (normative, docs/specs/spec-tenancy.md "Port" — do not
// "fix" this casing when copying the signature elsewhere): `tenantID`
// (capital `ID`) on this bare positional parameter; named DTO fields
// elsewhere in the system use `tenantId` (lowercase `d`) instead.

/**
 * Canonical port for resolving a tenant's usability and physical-placement
 * routing key. Every module that persists tenant-scoped data (and
 * `identity/`, for a usability check only) depends on this port — never on
 * `tenancy/`'s adapter or table directly (architecture rule 7).
 */
export interface TenantResolver {
  resolve(tenantID: string): Promise<TenantResolution>;
}

/**
 * Plain DTO in, plain DTO out (architecture rule 10) — `dbTarget` is a
 * routing key into the composition root's pool map, never a connection
 * string or live handle. `null` means "the default shared pool".
 *
 * `suspended`/`offboarding`/`not_found` never resolve to a `dbTarget`
 * (spec-tenancy.md decision 5 — tenant usability is enforced at this port,
 * not left to per-call-site checks).
 */
export type TenantResolution =
  | { ok: true; dbTarget: string | null }
  | { ok: false; reason: "not_found" | "suspended" | "offboarding" };

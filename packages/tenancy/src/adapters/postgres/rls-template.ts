// The canonical, copy-once RLS policy template (docs/plans/plan-phase-1.md
// "1. tenancy/" — "the reusable RLS policy template"; spec-tenancy.md
// decision 1). `llm-usage/` and `identity/` reuse this EXACT template and
// policy name against their own tenant-scoped tables this same phase, and
// every later tenant-data-owning module reuses it thereafter — that is the
// entire point of exporting it from here rather than letting each module
// hand-roll its own copy of this DDL.
//
// `FORCE ROW LEVEL SECURITY` is required, not optional: Postgres exempts the
// table owner from RLS by default, so an unforced policy silently does
// nothing when the application's own DB role owns the table (the common
// case). A missing/unset `app.tenant_id` makes the policy predicate
// evaluate against NULL, which matches no rows — a forgotten guard fails
// closed rather than leaking cross-tenant.
//
// The per-transaction guard is always `SET LOCAL`, never a bare `SET` —
// `SET LOCAL` is transaction-scoped and always reset at COMMIT/ROLLBACK; a
// bare `SET` is connection-scoped and can leak one tenant's session variable
// onto the next unrelated transaction that reuses the same physical
// connection under a transaction-mode pooler (PgBouncer et al.). This is a
// hard requirement, not a style preference (spec-tenancy.md decision 1).
//
// RLS is the fail-closed backstop, not a substitute for application-level
// filtering — every tenant-scoped query should still write its own
// `WHERE tenant_id = $1` (cheaper to read, catches bugs earlier).

/** `tenancy/`'s canonical choice of policy name — the spec fixes the
 * predicate, not the name; every applying module reuses this exact name so
 * a schema-lint can assert its presence. */
export const TENANT_ISOLATION_POLICY_NAME = "tenant_isolation";

/**
 * Builds the copy-once RLS DDL fragment for a tenant-scoped table:
 * `ENABLE` + `FORCE ROW LEVEL SECURITY` + the `tenant_isolation` policy.
 *
 * @param qualifiedTableName fully schema-qualified table name, e.g.
 *   `"llm_usage.llm_usage_log"` — the caller is responsible for qualifying
 *   it; this helper does not assume any particular schema.
 */
export function tenantIsolationRlsDdl(qualifiedTableName: string): string {
  return [
    `ALTER TABLE ${qualifiedTableName} ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE ${qualifiedTableName} FORCE ROW LEVEL SECURITY;`,
    `CREATE POLICY ${TENANT_ISOLATION_POLICY_NAME} ON ${qualifiedTableName}`,
    `  USING (tenant_id = current_setting('app.tenant_id')::uuid);`,
  ].join("\n");
}

/**
 * The parameterized equivalent of `SET LOCAL app.tenant_id = $1`. Plain
 * `SET`/`SET LOCAL` do not accept bind parameters over the wire protocol for
 * a custom GUC, so every consuming adapter's resolve-then-acquire sequence
 * issues this instead: `client.query(SET_LOCAL_TENANT_ID_SQL, [tenantId])`.
 * `set_config`'s third argument (`is_local = true`) gives it exactly
 * `SET LOCAL`'s transaction-scoped semantics — never `SET`'s
 * connection-scoped ones.
 */
export const SET_LOCAL_TENANT_ID_SQL = "SELECT set_config('app.tenant_id', $1, true)";

/**
 * Parameterized `SET LOCAL app.subject = $1` for the per-viewer read
 * variable (spec-shared-memory.md finding 9). Only the constant ships: the
 * RESTRICTIVE second-policy DDL is NOT shipped (P1-01: RLS not measured, no
 * non-superuser role; the SQL predicate and the leak law are the control).
 */
export const SET_LOCAL_SUBJECT_SQL = "SELECT set_config('app.subject', $1, true)";

// Shared test-support helper — NOT a test file (the vitest configs collect
// only `**/*.test.ts` / `**/*.integration.test.ts` / `**/*.e2e.test.ts`, so
// nothing under support/ is ever picked up as a suite).
//
// Why this defensive reset exists (formerly copy-pasted, comment and all,
// into every integration/E2E suite in apps/server that calls the real,
// TRACKED `runMigrations`):
//
// Other suites on the SAME shared compose/CI Postgres instance leave state
// behind that `schema_migrations` knows nothing about. The canonical case:
// packages/identity/src/adapters/postgres/identity-resolution.integration.test.ts
// creates a minimal, untracked `tenancy.tenant (id UUID PRIMARY KEY)`
// stand-in as its own FK fixture (deliberately, per architecture rule 11 —
// identity/ does not own tenancy/'s schema, so it never drops it). Because
// that stand-in table is never recorded in `schema_migrations`,
// `runMigrations`'s idempotency check (`alreadyApplied`) can't see it and
// re-issues the real, unguarded `CREATE TABLE tenancy.tenant (...)`, which
// then collides with the (differently-shaped) stand-in — order-independent:
// it fails whichever suite runs first. The same desync bites in the other
// direction too: wiping `schema_migrations` while any schema-scoped module's
// schema (tenancy, identity, wiki, accounts, ...) is still physically
// present makes the next `runMigrations` call fail with
// "relation ... already exists". Dropping every module schema AND the
// `schema_migrations` bookkeeping table together, as one unit, keeps the
// tracking and the physical schemas in sync regardless of what else has
// touched the shared instance — without requiring other modules' suites to
// change their (correct, rule-11) never-owns/never-drops behavior.
//
// The module list is derived from the SAME source of truth the migration
// runner itself walks — tools/module-graph.json via `getOrderedModules()`
// (seam L; see bootstrap/migration-order.ts) — never a hand-maintained copy.
// Schema-scoped modules name their Postgres schema after their module short
// name (rule 11 convention: tenancy, identity, wiki, accounts today), so a
// NEW schema-owning module is covered here with zero edits the moment it
// enters the module graph; `IF EXISTS` makes the drop a no-op for every
// module that owns no schema of its own.
//
// NOT covered here: module-owned tables that live in the `public` schema
// (indexing's documents/chunks/embeddings/... family, llm-usage's
// llm_usage_log/llm_pricing, connectors-runtime's connector_sync_state).
// Suites whose `runMigrations` call created those drop them at their own
// call sites, alongside this reset.
//
// `dropModuleSchemas`/`runMigrations` reset the WHOLE shared instance, not a
// suite-scoped slice of it — so two such suites running at once (e.g. two
// concurrently-launched vitest processes against the same shared dev/CI
// Postgres, not two files within one process: `vitest.integration.config.ts`
// already sets `fileParallelism: false` for that) race destructively.
// `acquireSchemaResetLock`/`releaseSchemaResetLock` below close that gap
// with a real cross-process Postgres advisory lock — see their own doc
// comments for the full rationale and the exact call sites every suite that
// calls `dropModuleSchemas` must use.

import { getOrderedModules } from "../../bootstrap/migration-order.js";
import type { PgClient } from "../../bootstrap/platform-bootstrap.js";

// Arbitrary, fixed 64-bit key for the `pg_advisory_lock`/`pg_advisory_unlock`
// pair below. No other code in this repo calls pg_advisory_lock (grepped
// clean 2026-08-21), so any constant is collision-free — this exact value
// carries no meaning beyond "the one lock every whole-schema-resetting
// suite in this repo shares." MUST stay identical across every caller: two
// different keys would each grant mutual exclusion only within their own
// group, defeating the point.
const SCHEMA_RESET_ADVISORY_LOCK_KEY = 847_362_915_003;

/**
 * Block until this suite has exclusive ownership of the shared dev/CI
 * Postgres instance's schema, then return. Every E2E/integration suite that
 * calls `dropModuleSchemas`/`runMigrations` against the ONE shared,
 * non-test-scoped Postgres instance (docs/ops/hosting.md; no per-suite
 * database or schema namespace exists) must call this immediately after
 * `client.connect()` and before its first destructive statement
 * (`dropModuleSchemas`), and must hold it for its ENTIRE lifetime — release
 * only after its own final teardown DROP statements, right before
 * `client.end()`.
 *
 * Why the lock has to span the whole suite, not just the drop+migrate step:
 * these suites don't just create shared schemas/tables in `beforeAll` and
 * drop them in `afterAll` — they read and write through them for the
 * suite's entire run. A second suite's `dropModuleSchemas` (which issues
 * `DROP SCHEMA "tenancy" CASCADE`, deleting every row in `tenancy.tenant`
 * along with the schema) racing in between would rip out a still-running
 * suite's tenant/session state out from under it, not just collide on
 * `CREATE TABLE` — reproduced directly: two suites launched concurrently
 * against this repo's shared dev Postgres failed with `tenant "..." is
 * not_found` and `schema "identity" does not exist` (i.e., destroyed
 * mid-test), not only the `relation "llm_usage_log" already exists`
 * DDL-collision symptom the automated overnight run first reported.
 *
 * Uses a real Postgres advisory lock (`pg_advisory_lock`), not an in-process
 * JS mutex: the race is BETWEEN concurrently-launched vitest processes
 * (e.g. two overnight-testing-loop runs, or a developer's local run
 * overlapping CI), which don't share JS memory, only the one Postgres
 * instance — and it blocks server-side with no busy-polling, satisfying
 * rule-testing rule 6 ("No sleep-based waits. Use deterministic
 * synchronization"). `pg_advisory_lock` is SESSION-scoped: even if a caller
 * fails to reach `releaseSchemaResetLock` (e.g. an earlier, unguarded
 * teardown step throws and aborts the rest of `afterAll`), the lock is
 * released automatically the moment `client.end()` runs or the holding
 * process exits and the connection drops — the same "at worst leaks a
 * resource, never deadlocks forever" posture `teardownStep`'s own doc
 * comment describes for every other teardown step in these suites.
 */
export async function acquireSchemaResetLock(client: PgClient): Promise<void> {
  await client.query("SELECT pg_advisory_lock($1);", [SCHEMA_RESET_ADVISORY_LOCK_KEY]);
}

/**
 * Release the lock `acquireSchemaResetLock` took. Call this as the LAST
 * teardown step in `afterAll`, after every DROP statement, immediately
 * before `client.end()`. Releasing any earlier hands exclusive schema
 * ownership to the next waiting suite while this suite's own drops may
 * still be in flight, recreating the exact race this pair exists to close.
 * Callers should wrap this in `teardownStep` (same convention as every
 * other teardown step here) so a failed unlock never prevents `client.end()`
 * from running — the session-scoped auto-release on connection close (see
 * `acquireSchemaResetLock`'s doc comment) covers that case regardless.
 */
export async function releaseSchemaResetLock(client: PgClient): Promise<void> {
  await client.query("SELECT pg_advisory_unlock($1);", [SCHEMA_RESET_ADVISORY_LOCK_KEY]);
}

/**
 * Drop every module's schema (`DROP SCHEMA IF EXISTS "<module>" CASCADE` for
 * each module in tools/module-graph.json, dependents before dependencies)
 * plus the `schema_migrations` bookkeeping table — the shared defensive
 * reset every integration/E2E suite that calls the real `runMigrations`
 * performs in its beforeAll/afterAll. See this file's header comment for the
 * full rationale.
 */
export async function dropModuleSchemas(client: PgClient): Promise<void> {
  // Reverse topological order (dependents first). CASCADE makes the order
  // semantically irrelevant, but dropping dependents before their
  // dependencies keeps the sequence principled rather than incidental.
  for (const moduleName of [...getOrderedModules()].reverse()) {
    await client.query(`DROP SCHEMA IF EXISTS "${moduleName}" CASCADE;`);
  }
  // projects/ keeps its tables in `public` (not a schema of its own), so the loop above misses them; left behind they
  // make the next suite's re-run of migration 0001 fail with "relation already exists".
  await client.query("DROP TABLE IF EXISTS project_source_secret, github_connect_state, github_connection, project_source, project CASCADE;");
  // conventions/ likewise keeps convention_run and convention_rule in `public`.
  await client.query("DROP TABLE IF EXISTS convention_run, convention_rule CASCADE;");
  await client.query("DROP TABLE IF EXISTS schema_migrations;");
}

/**
 * Run one `afterAll` teardown step without letting its failure abort the
 * rest of teardown.
 *
 * `afterAll` in this repo's E2E suites is a single async function — an
 * unhandled rejection from step N skips every step after it, including this
 * suite's own `dropModuleSchemas`/`DROP TABLE ... IF EXISTS` calls that
 * restore the "database ends empty" invariant every other suite on the
 * shared instance depends on (this file's header comment). That matters
 * because teardown steps are NOT independent of setup succeeding: e.g. a
 * suite closes a server handle its own `beforeAll` may never have finished
 * assigning (a prior, unrelated `beforeAll` failure — a transient one, or
 * simply a leftover table from an interrupted previous run — leaves the
 * variable `undefined`), or drops a role its `beforeAll` never got around to
 * creating. Diagnosed via a reproducible cascade: one suite's `beforeAll`
 * throwing left `llm_usage_log`/`connector_sync_state` behind because the
 * DROP statements after the first failing step never ran, and the NEXT
 * suite's own `runMigrations` then failed with "relation ... already
 * exists" — turning one flaky/interrupted run into a whole-suite outage.
 * Wrapping every teardown step here contains that: at worst a step leaks a
 * resource (e.g. an orphaned test role), which the next run's own
 * `DROP ... IF EXISTS`/defensive reset already tolerates; at best it
 * guarantees the table-drop steps that matter to every OTHER suite always
 * run. This does not mask a real test failure — the triggering `beforeAll`
 * exception still fails its own suite loudly; this only stops that failure
 * from cascading into unrelated suites via a broken shared database.
 */
export async function teardownStep(label: string, step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (error) {
    // Test-support/composition-layer code, not domain — logging here is
    // the same convention `search/domain`'s doc comment describes as living
    // at the adapters/composition layer (ground truth row 9).
    console.warn(`[test-teardown] ${label} failed, continuing cleanup:`, error);
  }
}

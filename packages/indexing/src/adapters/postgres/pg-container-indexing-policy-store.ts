// Postgres implementation of ContainerIndexingPolicyResolver AND
// ContainerIndexingPolicyAdmin (docs/plans/plan-container-indexing-policy.md
// Phase 1), one class over the same two tables like PgEnrichmentLayerConfigStore.
// Same (pools, tenantResolver) shape and withTenantScopedConnection helper; the
// tenant Layer 2/4 layer is read inline by RESOLVE_SQL (one statement on the ingest hot path) and falls
// back to defaultEnrichmentLayerConfig; an integration parity test pins it to PgEnrichmentLayerConfigStore.resolve.
//
// `set`/`delete` commit the policy row FIRST in its own transaction, then stamp
// `documents.llm_enrichment` in bounded batches (A3), each its own short
// transaction, SYNCHRONOUSLY inside the caller's request (there is no background
// worker) under a wall-clock budget (review pass 3 #2): when the budget is spent
// the loop stops and the result reports `stampsPending`; re-saving resumes it.
// Ingest-time monotone write guards already protect new writes meanwhile.
// Everything is tenant-scoped via RLS plus an explicit tenant_id predicate.

import type { TenantResolver } from "@knowhow/tenancy";

import { defaultEnrichmentLayerConfig } from "../../domain/enrichment-layer-defaults.js";
import { applySourceLlmOverride, ContainerPolicyLimitError, LLM_FORBIDDEN_SOURCE_LIST, normalizeContainerKey, MAX_POLICIES_PER_TENANT, resolveEffectivePolicy, sourcePolicyDefault, type EffectiveIndexingPolicy, type PolicyLayer } from "../../domain/container-indexing-policy.js";
import { DEFAULT_STAMP_BATCH_SIZE, DEFAULT_STAMP_BUDGET_MS, runStampBatches, stampDocumentsInBatches, type DocumentStampStore } from "../../domain/container-policy-stamping.js";
import type {
  ContainerIndexingPolicyAdmin,
  ContainerIndexingPolicyInput,
  ContainerIndexingPolicyResolver,
  ContainerIndexingPolicyView,
  ProjectPolicyLookup,
} from "../../domain/ports.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

/**
 * Postgres-side bound for resolve(), slightly below the 5 s race in resolveIndexingPolicy: the race
 * cannot cancel a query, so without this a slow store would keep pooled connections busy after every
 * fail-closed and exhaust the pool (review pass 4 #9).
 */
export const RESOLVE_STATEMENT_TIMEOUT_MS = 4000;

const SELECT_POLICY_SQL = `
  SELECT source, container_key, llm_enrichment, layer2_enabled, layer4_enabled, updated_at
  FROM container_indexing_policy
  WHERE tenant_id = $1 AND source = $2 AND container_key = $3
`;

const LIST_POLICY_SQL = `
  SELECT source, container_key, llm_enrichment, layer2_enabled, layer4_enabled, updated_at
  FROM container_indexing_policy
  WHERE tenant_id = $1
  ORDER BY source, container_key
`;

// MERGE semantics (review pass 3 #1): $4/$5/$6 are the values, $7/$8/$9 say whether the caller
// PROVIDED each field. Provided null clears to inherit; provided boolean sets; not provided keeps
// the stored value (an omitted field on a brand-new row is NULL). One atomic statement.
const UPSERT_POLICY_SQL = `
  INSERT INTO container_indexing_policy (tenant_id, source, container_key, llm_enrichment, layer2_enabled, layer4_enabled)
  VALUES ($1, $2, $3, $4::boolean, $5::boolean, $6::boolean)
  ON CONFLICT (tenant_id, source, container_key) DO UPDATE SET
    llm_enrichment = CASE WHEN $7::boolean THEN $4::boolean ELSE container_indexing_policy.llm_enrichment END,
    layer2_enabled = CASE WHEN $8::boolean THEN $5::boolean ELSE container_indexing_policy.layer2_enabled END,
    layer4_enabled = CASE WHEN $9::boolean THEN $6::boolean ELSE container_indexing_policy.layer4_enabled END,
    updated_at = now()
  RETURNING source, container_key, llm_enrichment, layer2_enabled, layer4_enabled, updated_at
`;

// A row whose three overrides are all NULL means nothing (inherit everything) and would only
// count against the cap, so a merge that ends all-NULL deletes the row (review pass 3 #5).
const DELETE_ALL_NULL_POLICY_SQL = `
  DELETE FROM container_indexing_policy
  WHERE tenant_id = $1 AND source = $2 AND container_key = $3
    AND llm_enrichment IS NULL AND layer2_enabled IS NULL AND layer4_enabled IS NULL
`;

// ONE statement for the ingest hot path (review pass 3 #6): the container row, the tenant default
// and the tenant Layer 2/4 override row. No cache — a cache would open a stale privacy window.
// $3 is NULL for a key-less document, which matches no policy row.
const RESOLVE_SQL = `
  SELECT p.llm_enrichment, p.layer2_enabled, p.layer4_enabled,
         (SELECT d.llm_enrichment_default FROM tenant_indexing_default d WHERE d.tenant_id = $1) AS tenant_default,
         c.layer2_enabled AS cfg_layer2, c.layer4_enabled AS cfg_layer4, (c.tenant_id IS NOT NULL) AS cfg_exists
  FROM (SELECT 1) one
  LEFT JOIN container_indexing_policy p ON p.tenant_id = $1 AND p.source = $2 AND p.container_key = $3::text
  LEFT JOIN enrichment_layer_config c ON c.tenant_id = $1 AND c.source = $2
`;

const DELETE_POLICY_SQL = `
  DELETE FROM container_indexing_policy WHERE tenant_id = $1 AND source = $2 AND container_key = $3
`;

const SELECT_TENANT_DEFAULT_SQL = `SELECT llm_enrichment_default FROM tenant_indexing_default WHERE tenant_id = $1`;

const UPSERT_TENANT_DEFAULT_SQL = `
  INSERT INTO tenant_indexing_default (tenant_id, llm_enrichment_default) VALUES ($1, $2)
  ON CONFLICT (tenant_id) DO UPDATE SET llm_enrichment_default = $2, updated_at = now()
`;

// Only rows not already matching are touched, so a re-run resumes where a
// failed run stopped and the loop is guaranteed to make progress. A row flipped ON has its
// ingest_fingerprint cleared (review pass 2 #4, narrowed by pass 3 #8) so the next ingest is not
// dedup-skipped and re-enriches it; a row flipped OFF needs no re-ingest, so its fingerprint stays.
const STAMP_BATCH_SQL = `
  WITH u AS (
    UPDATE documents SET llm_enrichment = $4, ingest_fingerprint = CASE WHEN $4 THEN NULL ELSE ingest_fingerprint END
    WHERE id IN (
      SELECT id FROM documents
      WHERE tenant_id = $1 AND source = $2 AND container_key = $3 AND llm_enrichment IS DISTINCT FROM $4
        -- A flip ON runs after the policy commit, outside it: re-check the policy is still ON so a concurrent
        -- set(off) that already stamped these rows false cannot be overwritten back to true (privacy fail-open).
        AND (NOT $4 OR COALESCE(
          (SELECT p.llm_enrichment FROM container_indexing_policy p WHERE p.tenant_id = $1 AND p.source = $2 AND p.container_key = $3),
          (SELECT t.llm_enrichment_default FROM tenant_indexing_default t WHERE t.tenant_id = $1),
          true))
        -- Forbidden sources (agent-notes, conventions) never flip ON, whatever a container or project row says ($6); RAPTOR and the graph read this stamp.
        AND (NOT $4 OR NOT ($2 = ANY($6::text[])))
      LIMIT $5
    )
    RETURNING 1
  )
  SELECT count(*)::int AS n FROM u
`;

// Tenant-default re-stamp: every document with no policy row that sets llm_enrichment for its
// (source, container_key) — including legacy container_key NULL rows, which can never match a
// policy (deliberate fail-safe when the default flips off; deviation from plan A4). A POLICY row
// whose llm_enrichment is NULL inherits the default, so its documents are re-stamped too (documents.llm_enrichment
// itself is NOT NULL DEFAULT true).
const STAMP_TENANT_DEFAULT_BATCH_SQL = `
  WITH u AS (
    UPDATE documents SET llm_enrichment = $2, ingest_fingerprint = CASE WHEN $2 THEN NULL ELSE ingest_fingerprint END
    WHERE id IN (
      SELECT d.id FROM documents d
      WHERE d.tenant_id = $1 AND d.llm_enrichment IS DISTINCT FROM $2
        -- Same re-check as STAMP_BATCH_SQL: never flip ON once the tenant default has gone back to off.
        AND (NOT $2 OR COALESCE((SELECT t.llm_enrichment_default FROM tenant_indexing_default t WHERE t.tenant_id = $1), true))
        AND NOT EXISTS (
          SELECT 1 FROM container_indexing_policy p
          WHERE p.tenant_id = d.tenant_id AND p.source = d.source AND p.container_key = d.container_key
            AND p.llm_enrichment IS NOT NULL
        )
        -- Derived sources (conventions) are hard LLM-off: a tenant default flipping ON must not stamp them true ($6), RAPTOR and the graph read that stamp.
        AND (NOT $2 OR NOT (d.source = ANY($6::text[])))
        -- plan-project-onboarding.md Phase 4: containers whose owning project has LLM off never flip ON by a tenant default ($4 sources, $5 keys, pairwise).
        AND NOT EXISTS (
          SELECT 1 FROM unnest($4::text[], $5::text[]) AS o(source, container_key)
          WHERE o.source = d.source AND o.container_key = d.container_key
        )
      LIMIT $3
    )
    RETURNING 1
  )
  SELECT count(*)::int AS n FROM u
`;

// Flips to OFF are the privacy-critical direction, so they run in the SAME transaction as the policy
// row write, in one statement with no wall-clock budget: the policy row and every stamp commit
// together or not at all, so no committed state has a flagged document still stamped true (a
// batch-job fail-open window). Flips to ON stay batched/budgeted: a pending ON is merely
// conservative (still excluded).
const STAMP_OFF_CONTAINER_SQL = `
  UPDATE documents SET llm_enrichment = false
  WHERE tenant_id = $1 AND source = $2 AND container_key = $3 AND llm_enrichment
`;
// $2/$3: containers whose project has LLM on ($2 sources, $3 keys, pairwise) — the project wins over the tenant default.
const STAMP_OFF_TENANT_DEFAULT_SQL = `
  UPDATE documents d SET llm_enrichment = false
  WHERE d.tenant_id = $1 AND d.llm_enrichment
    AND NOT EXISTS (
      SELECT 1 FROM container_indexing_policy p
      WHERE p.tenant_id = d.tenant_id AND p.source = d.source AND p.container_key = d.container_key
        AND p.llm_enrichment IS NOT NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM unnest($2::text[], $3::text[]) AS o(source, container_key)
      WHERE o.source = d.source AND o.container_key = d.container_key
    )
`;

// Served by the partial index idx_documents_unstamped (migration 0023): only legacy NULL-key rows are indexed,
// so the count is a small index scan that shrinks as documents get stamped.
export const COUNT_UNSTAMPED_BY_SOURCE_SQL = `
  SELECT source, count(*)::int AS n FROM documents WHERE tenant_id = $1 AND container_key IS NULL GROUP BY source
`;

// Per-tenant serialisation of NEW policy rows so the cap cannot be raced past; the xact lock is
// released at COMMIT and `set` uses one transaction per scoped() call.
const LOCK_TENANT_POLICIES_SQL = `SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`;
const COUNT_POLICIES_SQL = `SELECT count(*)::int AS n FROM container_indexing_policy WHERE tenant_id = $1`;
const POLICY_EXISTS_SQL = `SELECT 1 FROM container_indexing_policy WHERE tenant_id = $1 AND source = $2 AND container_key = $3`;

const COUNT_STAMPED_ONE_CONTAINER_SQL = `
  SELECT count(*)::int AS n FROM documents WHERE tenant_id = $1 AND source = $2 AND container_key = $3
`;

/** Cap on the stamped-container suggestion list and on the per-container count (bounded work per admin load). */
export const MAX_STAMPED_CONTAINERS = 200;
export const MAX_COUNTED_DOCUMENTS = 1000;

// matchedDocumentCount for ONLY the given (source, container_key) pairs, via idx_documents_container_policy.
export const COUNT_STAMPED_FOR_PAIRS_SQL = `
  SELECT p.source, p.container_key,
         (SELECT count(*)::int FROM documents d WHERE d.tenant_id = $1 AND d.source = p.source AND d.container_key = p.container_key) AS n
  FROM unnest($2::text[], $3::text[]) AS p(source, container_key)
`;

// Suggestions: distinct stamped containers in index order, stopped early by LIMIT; each count is itself capped.
export const LIST_STAMPED_CONTAINERS_SQL = `
  SELECT s.source, s.container_key,
         (SELECT count(*)::int FROM (
            SELECT 1 FROM documents d WHERE d.tenant_id = $1 AND d.source = s.source AND d.container_key = s.container_key LIMIT ${MAX_COUNTED_DOCUMENTS}
          ) c) AS n
  FROM (
    SELECT source, container_key FROM documents WHERE tenant_id = $1 AND container_key IS NOT NULL
    GROUP BY source, container_key ORDER BY source, container_key LIMIT $2
  ) s
  ORDER BY s.source, s.container_key
`;

interface PolicyRow {
  source: string;
  container_key: string;
  llm_enrichment: boolean | null;
  layer2_enabled: boolean | null;
  layer4_enabled: boolean | null;
  updated_at: Date | string;
}

interface ResolveRow {
  llm_enrichment: boolean | null;
  layer2_enabled: boolean | null;
  layer4_enabled: boolean | null;
  tenant_default: boolean | null;
  cfg_layer2: boolean | null;
  cfg_layer4: boolean | null;
  cfg_exists: boolean;
}

function toView(row: PolicyRow): ContainerIndexingPolicyView {
  return {
    source: row.source,
    containerKey: row.container_key,
    llmEnrichment: row.llm_enrichment,
    layer2Enabled: row.layer2_enabled,
    layer4Enabled: row.layer4_enabled,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

// A10: exact, case-sensitive match on the trimmed key. An empty key can never
// name a container, so it is rejected rather than silently stored.
function normalizeKey(containerKey: string): string {
  const key = normalizeContainerKey(containerKey);
  if (key === undefined) {
    throw new Error("containerKey must not be empty");
  }
  return key;
}

/** The master switch once a project may own the container: the container row can only narrow the project (D15). */
function effectiveLlm(project: { llmEnrichment: boolean } | null, container: boolean | null, tenantDefault: boolean): boolean {
  return project ? project.llmEnrichment && container !== false : (container ?? tenantDefault);
}

/** `scope` is the `indexing_policy_stamp_errors_total` label; the rest is for the log. */
export type StampErrorContext = { scope: "tenant_default"; tenantId: string } | { scope: "container"; tenantId: string; source: string; containerKey: string };

function containerLayerOf(row: ResolveRow | undefined): PolicyLayer {
  return { llmEnrichment: row?.llm_enrichment ?? undefined, layer2Enabled: row?.layer2_enabled ?? undefined, layer4Enabled: row?.layer4_enabled ?? undefined };
}

/** The tenant layer: the stored enrichment-layer config when present, else the source/language defaults. */
function tenantLayerOf(row: ResolveRow | undefined, req: { source: string; language?: string | null }): PolicyLayer {
  const layers = row?.cfg_exists ? { layer2Enabled: row.cfg_layer2 ?? undefined, layer4Enabled: row.cfg_layer4 ?? undefined } : defaultEnrichmentLayerConfig(req.source, req.language);
  return { llmEnrichment: row?.tenant_default ?? undefined, layer2Enabled: layers.layer2Enabled, layer4Enabled: layers.layer4Enabled };
}

export class PgContainerIndexingPolicyStore
  implements ContainerIndexingPolicyResolver, ContainerIndexingPolicyAdmin, DocumentStampStore
{
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
    private readonly options: {
      stampBatchSize?: number;
      /** Wall-clock budget for the synchronous stamping loop (default DEFAULT_STAMP_BUDGET_MS). */
      stampBudgetMs?: number;
      /** Injectable clock for the budget (tests). */
      now?: () => number;
      /** Fired when a re-stamp stops early (the next ingest or edit finishes it). Feeds `indexing_policy_stamp_errors_total{scope}` (built at the composition root); `ctx` goes to the log only, never a label. */
      onStampError?: (error: unknown, ctx: StampErrorContext) => void;
      maxPoliciesPerTenant?: number;
      /** Fired when the forbidden-source override had to turn LLM enrichment off (policy drift); counted here, at the caller, never inside `applySourceLlmOverride`. */
      onEnrichmentBlocked?: (source: string) => void;
      /** `statement_timeout` for the resolve() statement (default RESOLVE_STATEMENT_TIMEOUT_MS). */
      resolveStatementTimeoutMs?: number;
      /**
       * plan-project-onboarding.md Phase 4: lets the re-stamping paths (set/delete/setTenantDefault) honour the project tier,
       * so none of them can flip ON a document whose owning project has LLM off. A lookup failure aborts the admin call
       * (never a silent flip ON); the caller retries.
       */
      projectPolicy?: ProjectPolicyLookup;
    } = {},
  ) {}

  private get budget(): { budgetMs: number; now?: () => number } {
    return { budgetMs: this.options.stampBudgetMs ?? DEFAULT_STAMP_BUDGET_MS, now: this.options.now };
  }

  private get maxPolicies(): number {
    return this.options.maxPoliciesPerTenant ?? MAX_POLICIES_PER_TENANT;
  }

  private scoped<T>(tenantId: string, fn: Parameters<typeof withTenantScopedConnection<T>>[3], options?: { statementTimeoutMs?: number }): Promise<T> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, fn, options);
  }

  async resolve(req: { tenantId: string; source: string; containerKey?: string; language?: string | null; project?: PolicyLayer }): Promise<EffectiveIndexingPolicy> {
    const key = normalizeContainerKey(req.containerKey) ?? null;
    const row = await this.scoped(req.tenantId, async (client) => {
      const { rows } = await client.query<ResolveRow>(RESOLVE_SQL, [req.tenantId, req.source, key]);
      return rows[0];
    }, { statementTimeoutMs: this.options.resolveStatementTimeoutMs ?? RESOLVE_STATEMENT_TIMEOUT_MS });
    const resolved = resolveEffectivePolicy({
      // No policy row yields all-NULL columns, which resolve identically to "no container layer".
      project: req.project,
      container: containerLayerOf(row),
      tenant: tenantLayerOf(row, req),
      sourceDefault: sourcePolicyDefault(req.source, req.language),
    });
    if (LLM_FORBIDDEN_SOURCE_LIST.includes(req.source) && (resolved.llmEnrichment || resolved.layer2Enabled || resolved.layer4Enabled)) this.options.onEnrichmentBlocked?.(req.source);
    return applySourceLlmOverride(req.source, resolved);
  }

  async get(tenantId: string, source: string, containerKey: string): Promise<ContainerIndexingPolicyView | null> {
    const key = normalizeKey(containerKey);
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<PolicyRow>(SELECT_POLICY_SQL, [tenantId, source, key]);
      return rows[0] ? toView(rows[0]) : null;
    });
  }

  async list(tenantId: string): Promise<ContainerIndexingPolicyView[]> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<PolicyRow>(LIST_POLICY_SQL, [tenantId]);
      return rows.map(toView);
    });
  }

  async set(
    tenantId: string,
    source: string,
    containerKey: string,
    input: ContainerIndexingPolicyInput,
  ): Promise<{ policy: ContainerIndexingPolicyView | null; stampsPending: boolean }> {
    const key = normalizeKey(containerKey);
    const project = (await this.options.projectPolicy?.lookup(tenantId, source, key)) ?? null;
    const { policy, target, stampedOff } = await this.scoped(tenantId, async (client) => {
      await client.query(LOCK_TENANT_POLICIES_SQL, [tenantId]);
      const exists = (await client.query(POLICY_EXISTS_SQL, [tenantId, source, key])).rows.length > 0;
      // A brand-new row that provides only nulls ends up deleted below, so it never counts against the cap.
      const createsRow = !exists && [input.llmEnrichment, input.layer2Enabled, input.layer4Enabled].some((v) => v !== undefined && v !== null);
      if (createsRow) {
        const count = (await client.query<{ n: number }>(COUNT_POLICIES_SQL, [tenantId])).rows[0]?.n ?? 0;
        if (count >= this.maxPolicies) {
          throw new ContainerPolicyLimitError(this.maxPolicies);
        }
      }
      const { rows } = await client.query<PolicyRow>(UPSERT_POLICY_SQL, [
        tenantId,
        source,
        key,
        input.llmEnrichment ?? null,
        input.layer2Enabled ?? null,
        input.layer4Enabled ?? null,
        input.llmEnrichment !== undefined,
        input.layer2Enabled !== undefined,
        input.layer4Enabled !== undefined,
      ]);
      const merged = toView(rows[0]!);
      const allNull = merged.llmEnrichment === null && merged.layer2Enabled === null && merged.layer4Enabled === null;
      if (allNull) {
        await client.query(DELETE_ALL_NULL_POLICY_SQL, [tenantId, source, key]);
      }
      const defaults = await client.query<{ llm_enrichment_default: boolean }>(SELECT_TENANT_DEFAULT_SQL, [tenantId]);
      const tenantDefault = defaults.rows[0]?.llm_enrichment_default ?? true;
      const policy = allNull ? null : merged;
      // A cleared row inherits the tenant default, so it re-stamps to that; under a project the row may only narrow it (D15).
      const target = effectiveLlm(project, policy?.llmEnrichment ?? null, tenantDefault);
      if (!target) await client.query(STAMP_OFF_CONTAINER_SQL, [tenantId, source, key]);
      return { policy, target, stampedOff: !target };
    });

    if (stampedOff) return { policy, stampsPending: false };
    const { stampsPending } = await this.stamp(tenantId, source, key, target);
    return { policy, stampsPending };
  }

  async delete(tenantId: string, source: string, containerKey: string, options: { restamp?: boolean } = {}): Promise<{ stampsPending: boolean }> {
    const key = normalizeKey(containerKey);
    if (options.restamp === false) {
      await this.scoped(tenantId, (client) => client.query(DELETE_POLICY_SQL, [tenantId, source, key]));
      return { stampsPending: false };
    }
    const project = (await this.options.projectPolicy?.lookup(tenantId, source, key)) ?? null;
    const inherited = await this.scoped(tenantId, async (client) => {
      await client.query(DELETE_POLICY_SQL, [tenantId, source, key]);
      const { rows } = await client.query<{ llm_enrichment_default: boolean }>(SELECT_TENANT_DEFAULT_SQL, [tenantId]);
      // With the override gone the container inherits the project's choice, else the tenant default.
      const target = effectiveLlm(project, null, rows[0]?.llm_enrichment_default ?? true);
      if (!target) await client.query(STAMP_OFF_CONTAINER_SQL, [tenantId, source, key]);
      return target;
    });
    return inherited ? this.stamp(tenantId, source, key, true) : { stampsPending: false };
  }

  async restamp(tenantId: string, source: string, containerKey: string): Promise<{ stampsPending: boolean }> {
    const key = normalizeKey(containerKey);
    const project = (await this.options.projectPolicy?.lookup(tenantId, source, key)) ?? null;
    const target = await this.scoped(tenantId, async (client) => {
      const row = (await client.query<PolicyRow>(SELECT_POLICY_SQL, [tenantId, source, key])).rows[0];
      const { rows } = await client.query<{ llm_enrichment_default: boolean }>(SELECT_TENANT_DEFAULT_SQL, [tenantId]);
      // The container row may only narrow the project (D15); off is stamped in this tx so no committed state has it on.
      const target = effectiveLlm(project, row ? toView(row).llmEnrichment : null, rows[0]?.llm_enrichment_default ?? true);
      if (!target) await client.query(STAMP_OFF_CONTAINER_SQL, [tenantId, source, key]);
      return target;
    });
    return target ? this.stamp(tenantId, source, key, true) : { stampsPending: false };
  }

  async getTenantDefault(tenantId: string): Promise<{ llmEnrichmentDefault: boolean }> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ llm_enrichment_default: boolean }>(SELECT_TENANT_DEFAULT_SQL, [tenantId]);
      return { llmEnrichmentDefault: rows[0]?.llm_enrichment_default ?? true };
    });
  }

  // Default row first (new ingests are protected at once), then re-stamp, in bounded batches,
  // every document with no policy row that sets its own llmEnrichment — see STAMP_TENANT_DEFAULT_BATCH_SQL.
  async setTenantDefault(tenantId: string, llmEnrichmentDefault: boolean): Promise<{ llmEnrichmentDefault: boolean; stampsPending: boolean }> {
    // Read before writing anything: a failing project lookup aborts a flip ON rather than re-stamping blind.
    const projectOff = llmEnrichmentDefault ? ((await this.options.projectPolicy?.llmOffContainers(tenantId)) ?? []) : [];
    const projectOn = llmEnrichmentDefault ? [] : ((await this.options.projectPolicy?.llmOnContainers(tenantId)) ?? []);
    await this.scoped(tenantId, async (client) => {
      await client.query(UPSERT_TENANT_DEFAULT_SQL, [tenantId, llmEnrichmentDefault]);
      if (!llmEnrichmentDefault) await client.query(STAMP_OFF_TENANT_DEFAULT_SQL, [tenantId, projectOn.map((c) => c.source), projectOn.map((c) => c.containerKey)]);
    });
    if (!llmEnrichmentDefault) return { llmEnrichmentDefault, stampsPending: false };
    const { stampsPending } = await runStampBatches(
      (limit) =>
        this.scoped(tenantId, async (client) => {
          const { rows } = await client.query<{ n: number }>(STAMP_TENANT_DEFAULT_BATCH_SQL, [tenantId, llmEnrichmentDefault, limit, projectOff.map((c) => c.source), projectOff.map((c) => c.containerKey), LLM_FORBIDDEN_SOURCE_LIST]);
          return rows[0]?.n ?? 0;
        }),
      this.options.stampBatchSize ?? DEFAULT_STAMP_BATCH_SIZE,
      (error) => {
        this.reportStampError(error, { scope: "tenant_default", tenantId });
      },
      this.budget,
    );
    return { llmEnrichmentDefault, stampsPending };
  }

  async countUnstampedBySource(tenantId: string): Promise<Record<string, number>> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ source: string; n: number }>(COUNT_UNSTAMPED_BY_SOURCE_SQL, [tenantId]);
      return Object.fromEntries(rows.map((r) => [r.source, r.n]));
    });
  }

  async countStampedForContainer(tenantId: string, source: string, containerKey: string): Promise<number> {
    const key = normalizeKey(containerKey);
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ n: number }>(COUNT_STAMPED_ONE_CONTAINER_SQL, [tenantId, source, key]);
      return rows[0]?.n ?? 0;
    });
  }

  async countStampedForContainers(
    tenantId: string,
    pairs: Array<{ source: string; containerKey: string }>,
  ): Promise<Array<{ source: string; containerKey: string; documentCount: number }>> {
    if (pairs.length === 0) return [];
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ source: string; container_key: string; n: number }>(COUNT_STAMPED_FOR_PAIRS_SQL, [
        tenantId,
        pairs.map((p) => p.source),
        pairs.map((p) => p.containerKey),
      ]);
      return rows.map((r) => ({ source: r.source, containerKey: r.container_key, documentCount: r.n }));
    });
  }

  async listStampedContainers(tenantId: string): Promise<{ containers: Array<{ source: string; containerKey: string; documentCount: number }>; truncated: boolean }> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ source: string; container_key: string; n: number }>(LIST_STAMPED_CONTAINERS_SQL, [tenantId, MAX_STAMPED_CONTAINERS + 1]);
      const containers = rows.slice(0, MAX_STAMPED_CONTAINERS).map((r) => ({ source: r.source, containerKey: r.container_key, documentCount: r.n }));
      return { containers, truncated: rows.length > MAX_STAMPED_CONTAINERS };
    });
  }

  async stampBatch(req: { tenantId: string; source: string; containerKey: string; llmEnrichment: boolean; limit: number }): Promise<number> {
    return this.scoped(req.tenantId, async (client) => {
      const { rows } = await client.query<{ n: number }>(STAMP_BATCH_SQL, [
        req.tenantId,
        req.source,
        req.containerKey,
        req.llmEnrichment,
        req.limit,
        LLM_FORBIDDEN_SOURCE_LIST,
      ]);
      return rows[0]?.n ?? 0;
    });
  }

  private reportStampError(error: unknown, ctx: StampErrorContext): void {
    if (this.options.onStampError) this.options.onStampError(error, ctx);
    else console.error(ctx.scope === "container" ? "indexing: container policy stamping incomplete" : "indexing: tenant default stamping incomplete", { ...ctx, error: String(error) });
  }

  private stamp(tenantId: string, source: string, containerKey: string, llmEnrichment: boolean): Promise<{ stampsPending: boolean }> {
    return stampDocumentsInBatches(
      this,
      { tenantId, source, containerKey, llmEnrichment },
      this.options.stampBatchSize ?? DEFAULT_STAMP_BATCH_SIZE,
      (error) => {
        this.reportStampError(error, { scope: "container", tenantId, source, containerKey });
      },
      this.budget,
    );
  }
}

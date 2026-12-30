// Workstream 5 Phase 1 (docs/plans/plan-workstream-5.md): reproducible
// measurement of the dense (vector) candidate arm at realistic scale. A
// MEASUREMENT ARTIFACT, not a gated test (same status as W3 Phase 6's scale
// check) — the pure helpers below are unit-tested; the run is manual.
//
// What it records, per seeded size: pgvector `extversion`; p50/p95 of the
// shipped `PgIndexQuery.searchCandidates` at limit 50/150/500 (warm); an
// exact-kNN baseline (`enable_indexscan`/`enable_bitmapscan` off, brute-force
// ORDER BY embedding <=> $1) and ANN recall@limit against it; index vs table
// size. After the last size it adds a two-tenant shape: a small tenant inside
// the large tenant's global HNSW index, reporting how many of its (at most 50)
// rows come back (the filter-after-ANN starvation case).
//
// Seeding goes through @knowhow/indexing's barrel-exported PgDocumentStore
// (architecture rules 11/14 — never raw INSERTs into module tables). The
// exact baseline is a READ-ONLY SELECT against `embeddings` (the plan's
// explicit requirement; no write, tenant-scoped under RLS).
//
// PLAN CAPTURE (the shipped SQL is deliberately NOT exported): enable
// auto_explain on the scratch DB only, then run this tool and read the
// server log for the statement that references `idx_embeddings_hnsw`:
//   ALTER DATABASE <scratch> SET session_preload_libraries = 'auto_explain';
//   ALTER DATABASE <scratch> SET auto_explain.log_min_duration = 0;
//   ALTER DATABASE <scratch> SET auto_explain.log_analyze = on;
// (new sessions pick it up; `ALTER DATABASE ... RESET ALL` afterwards). The
// plan is "index" if `idx_embeddings_hnsw` appears, "hash/seq join" otherwise.
//
// OQ5 visibility variant (docs/specs/spec-shared-memory.md finding 9): add `--visibility [--read-role <role>]
// --sizes 50000,200000 --ef-search 40,100`; see runVisibility below. The tool never creates databases or roles.
//
// G0 (docs/plans/plan-memory-groups.md D2.7): `--visibility --groups 0,1,10,50 [--group-pct 20]` also seeds `group` docs
// (200-group pool) and measures the viewer predicate extended by `OR (visibility = 'group' AND group_id = ANY($4::uuid[]))`
// with a viewer in N groups, against the same data's current org/own predicate (arms sql-join/sql-denorm).
//
// Usage (scratch DB only — assertSafeTestPostgres needs "test" or "ci" in the name;
// migrations must already be applied, `pnpm run migrate:apply`):
//   POSTGRES_DB=knowhow_test_p6_scale pnpm run scale:dense-arm -- \
//     [--sizes 50000,200000,500000] [--reps 20] [--queries 20] [--json <path>]
//     [--ef-search 40,64,100,200,400] [--iterative-scan relaxed_order,strict_order]
// (Phase 4 sweep: each value is an extra arm through PgIndexQuery's knobs-on
// statement; per-arm p50/p95, recall vs exact, short-return rate.)
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import {
  PgDocumentStore,
  PgIndexQuery,
  AgeGraphStore,
  ITERATIVE_SCAN_MODES,
  type DocumentWrite,
  type IterativeScanMode,
} from "@knowhow/indexing";
import { ARM_CONCURRENCY, recallAtK } from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, SET_LOCAL_TENANT_ID_SQL } from "@knowhow/tenancy";

import assertSafeTestPostgres from "./assert-safe-test-postgres.js";

const DIMENSIONS = 384;
const CHUNKS_PER_DOC = 50; // mirrors W3's scale check (10,000 docs x 50)
const LIMITS = [50, 150, 500] as const;
const GROUP_POOL = 200; // G0 seed: distinct group ids spread over the group-visibility docs (the plan's hard per-member max)
const DEFAULT_SIZES = [50_000, 200_000, 500_000];

// --- Pure helpers (unit-tested) ----------------------------------------------

export interface ScaleArgs {
  sizes: number[];
  reps: number;
  queries: number;
  /** Phase 4 sweep: each entry is one knobs-on arm (empty ⇒ shipped statement only). */
  efSearch: number[];
  iterativeScan: IterativeScanMode[];
  /** Parsed only (plan-workstream-6 1b scheduler is D9-gated); default is production's ARM_CONCURRENCY. */
  armConcurrency: number;
  jsonPath?: string;
  /** OQ5 (spec-shared-memory finding 9): measure the visibility/RLS variant instead of the dense arm. */
  visibility: boolean;
  privatePct: number;
  owners: number;
  /** Pre-existing non-superuser role (the tool never creates roles); absent ⇒ RLS arms are skipped. */
  readRole?: string;
  /** G0 (docs/plans/plan-memory-groups.md D2.7): viewer group-set sizes to measure `group_id = ANY($uuid[])` with; empty ⇒ no group arm. */
  groups: number[];
  groupPct: number;
}

function positiveInt(flag: string, raw: string | undefined): number {
  const n = Number(raw);
  if (raw === undefined || !Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} requires a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function positiveIntList(flag: string, value: string | undefined): number[] {
  return (value ?? "").split(",").map((s) => positiveInt(flag, s));
}

function iterativeScanList(value: string | undefined): IterativeScanMode[] {
  return (value ?? "").split(",").map((s) => {
    if (!(ITERATIVE_SCAN_MODES as readonly string[]).includes(s) || s === "off") {
      throw new Error(`--iterative-scan entries must be relaxed_order|strict_order, got ${JSON.stringify(s)}`);
    }
    return s as IterativeScanMode;
  });
}

function ascendingSizes(value: string | undefined): number[] {
  const sizes = positiveIntList("--sizes", value);
  if (sizes.some((s, j) => j > 0 && s <= sizes[j - 1]!)) {
    throw new Error("--sizes must be strictly ascending (seeding is cumulative)");
  }
  return sizes;
}

export function parseScaleArgs(argv: readonly string[]): ScaleArgs {
  const args: ScaleArgs = { sizes: DEFAULT_SIZES, reps: 20, queries: 20, efSearch: [], iterativeScan: [], armConcurrency: ARM_CONCURRENCY, visibility: false, privatePct: 20, owners: 20, groups: [], groupPct: 20 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--") {
      continue;
    }
    if (flag === "--sizes") {
      args.sizes = ascendingSizes(value);
    } else if (flag === "--reps") {
      args.reps = positiveInt(flag, value);
    } else if (flag === "--queries") {
      args.queries = positiveInt(flag, value);
    } else if (flag === "--ef-search") {
      args.efSearch = positiveIntList(flag, value);
    } else if (flag === "--iterative-scan") {
      args.iterativeScan = iterativeScanList(value);
    } else if (flag === "--arm-concurrency") {
      args.armConcurrency = positiveInt(flag, value);
    } else if (flag === "--visibility") {
      args.visibility = true;
      continue; // boolean flag: takes no value
    } else if (flag === "--private-pct") {
      args.privatePct = positiveInt(flag, value);
      if (args.privatePct > 100) {
        throw new Error("--private-pct must be 1..100");
      }
    } else if (flag === "--owners") {
      args.owners = positiveInt(flag, value);
    } else if (flag === "--groups") {
      args.groups = (value ?? "").split(",").map((s) => {
        const n = Number(s);
        if (!Number.isInteger(n) || n < 0 || n > GROUP_POOL) {
          throw new Error(`--groups entries must be integers 0..${GROUP_POOL}, got ${JSON.stringify(s)}`);
        }
        return n;
      });
    } else if (flag === "--group-pct") {
      args.groupPct = positiveInt(flag, value);
    } else if (flag === "--read-role") {
      if (value === undefined || !/^[a-z_][a-z0-9_]*$/.test(value)) {
        throw new Error("--read-role requires a plain lowercase role name");
      }
      args.readRole = value;
    } else if (flag === "--json") {
      if (value === undefined) {
        throw new Error("--json requires a path");
      }
      args.jsonPath = value;
    } else {
      throw new Error(`unknown argument ${JSON.stringify(flag)}`);
    }
    i += 1;
  }
  return args;
}

/** Nearest-rank percentile (p in (0,100]) of an unsorted sample. */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) {
    throw new Error("percentile of an empty sample");
  }
  if (!(p > 0 && p <= 100)) {
    throw new Error(`percentile p must be in (0, 100], got ${p}`);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

/** |ann ∩ exactTopK| / k, with k = exact.length (an exact set shorter than the
 * requested limit means the table held fewer rows; recall is vs what exists). */
export function recallAtExactSize(ann: readonly string[], exact: readonly string[]): number {
  return exact.length === 0 ? 0 : recallAtK(ann, new Set(exact), exact.length);
}

/** Deterministic private/owner split for document `seq` (OQ5 seed): `privatePct` of every 100 docs are private,
 * spread round-robin over `owners` owners; the rest are org-visible with no owner. */
export function assignVisibility(
  seq: number,
  privatePct: number,
  owners: number,
): { visibility: "private" | "org"; ownerSubject: string | null } {
  return seq % 100 < privatePct
    ? { visibility: "private", ownerSubject: `owner-${seq % owners}` }
    : { visibility: "org", ownerSubject: null };
}

/** G0 seed: like assignVisibility, but `groupPct` of every 100 docs (after the private ones) are `group` docs spread
 * round-robin over `GROUP_POOL` groups; the rest stay org. Group docs keep an owner (the author), as in the plan's D1. */
export function assignVisibilityWithGroups(
  seq: number,
  privatePct: number,
  owners: number,
  groupPct: number,
): { visibility: "private" | "org" | "group"; ownerSubject: string | null; groupIndex: number | null } {
  const slot = seq % 100;
  if (slot < privatePct) {
    return { visibility: "private", ownerSubject: `owner-${seq % owners}`, groupIndex: null };
  }
  if (slot < privatePct + groupPct) {
    return { visibility: "group", ownerSubject: `owner-${seq % owners}`, groupIndex: seq % GROUP_POOL };
  }
  return { visibility: "org", ownerSubject: null, groupIndex: null };
}

/** Random unit vector — synthetic, so recall is a property of the index
 * structure on unstructured data (a hard case for HNSW), not of any corpus. */
export function randomUnitVector(dims: number, rand: () => number = Math.random): number[] {
  const v = Array.from({ length: dims }, () => rand() * 2 - 1);
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

// --- Measurement run (manual) --------------------------------------------------

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const start = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - start };
}

// --- OQ5 visibility / RLS variant (spec-shared-memory finding 9) -----------------
// Self-contained: the documents/embeddings visibility columns do not exist yet (Phase 1 migrations come
// later), so this seeds its OWN scratch tables in schema oq5_scale (dropped at the end) shaped like
// embeddings + documents. The module tables are never touched. Arms:
//   sql-join    owner connection, `JOIN docs` predicate in the query (no RLS)
//   sql-denorm  owner connection, predicate on denormalised columns of emb (no RLS)
//   rls-join    --read-role + RESTRICTIVE policy with EXISTS to docs
//   rls-denorm  --read-role + RESTRICTIVE policy on denormalised columns
// Every arm also has a tenant_isolation policy / tenant filter, so only the second variable differs.
const OQ5_TENANTS = 5;
const OQ5_VIEWER = "owner-0";
const OQ5_LIMIT = 50;

async function seedOq5(pool: Pool, chunks: number, from: number, args: ScaleArgs, tenantIds: string[], groupPool: string[]): Promise<number> {
  const BATCH_DOCS = 20; // 1000 chunks per INSERT
  let seeded = from;
  while (seeded < chunks) {
    const docIds: string[] = [];
    const docTenants: string[] = [];
    const docVis: string[] = [];
    const docOwners: Array<string | null> = [];
    const docGroups: Array<string | null> = [];
    const eGroup: Array<string | null> = [];
    const eDoc: string[] = [];
    const eTenant: string[] = [];
    const eVis: string[] = [];
    const eOwner: Array<string | null> = [];
    const eVec: string[] = [];
    for (let d = 0; d < BATCH_DOCS && seeded < chunks; d += 1) {
      const seq = seeded / CHUNKS_PER_DOC;
      const id = randomUUID();
      const tenant = tenantIds[seq % OQ5_TENANTS]!;
      const grouped = args.groups.length > 0 ? assignVisibilityWithGroups(seq, args.privatePct, args.owners, args.groupPct) : null;
      const { visibility, ownerSubject } = grouped ?? assignVisibility(seq, args.privatePct, args.owners);
      const groupId = grouped?.groupIndex == null ? null : groupPool[grouped.groupIndex]!;
      docGroups.push(groupId);
      docIds.push(id);
      docTenants.push(tenant);
      docVis.push(visibility);
      docOwners.push(ownerSubject);
      for (let c = 0; c < CHUNKS_PER_DOC; c += 1) {
        eDoc.push(id);
        eTenant.push(tenant);
        eVis.push(visibility);
        eOwner.push(ownerSubject);
        eGroup.push(groupId);
        eVec.push(`[${randomUnitVector(DIMENSIONS).join(",")}]`);
      }
      seeded += CHUNKS_PER_DOC;
    }
    await pool.query(
      "INSERT INTO oq5_scale.docs (id, tenant_id, visibility, owner_subject, group_id) SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::uuid[])",
      [docIds, docTenants, docVis, docOwners, docGroups],
    );
    await pool.query(
      "INSERT INTO oq5_scale.emb (doc_id, tenant_id, visibility, owner_subject, group_id, embedding) SELECT a, b, c, d, g, e::vector FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::uuid[], $6::text[]) AS t(a, b, c, d, g, e)",
      [eDoc, eTenant, eVis, eOwner, eGroup, eVec],
    );
  }
  return seeded;
}

type Oq5Arm = "sql-join" | "sql-denorm" | "rls-join" | "rls-denorm" | "grp-join" | "grp-denorm" | "rls-grp-denorm";
// G2 (plan-memory-groups.md OQ5): the group-aware RLS backstop. `app.groups` is a comma list parsed with NULLIF, so an unset or empty
// setting is the empty set and a malformed id fails the uuid cast (the query errors, it never widens).
const OQ5_RLS_GROUP_POLICY = `CREATE POLICY vis ON oq5_scale.emb AS RESTRICTIVE USING (visibility = 'org' OR owner_subject = current_setting('app.viewer', true) OR (visibility = 'group' AND group_id = ANY (string_to_array(NULLIF(current_setting('app.groups', true), ''), ',')::uuid[])))`;
const OQ5_POLICY: Record<"rls-join" | "rls-denorm", string> = {
  "rls-join": `CREATE POLICY vis ON oq5_scale.emb AS RESTRICTIVE USING (EXISTS (SELECT 1 FROM oq5_scale.docs d WHERE d.id = emb.doc_id AND (d.visibility = 'org' OR d.owner_subject = current_setting('app.viewer', true))))`,
  "rls-denorm": `CREATE POLICY vis ON oq5_scale.emb AS RESTRICTIVE USING (visibility = 'org' OR owner_subject = current_setting('app.viewer', true))`,
};

async function oq5Query(pool: Pool, arm: Oq5Arm, role: string | undefined, tenant: string, vec: string, ef: number, viewerGroups: string[] = []): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (arm.startsWith("rls")) {
      await client.query(`SET LOCAL ROLE ${role}`); // role name validated by parseScaleArgs
    }
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.viewer', $2, true), set_config('app.groups', $3, true)", [tenant, OQ5_VIEWER, viewerGroups.join(",")]);
    await client.query(`SET LOCAL hnsw.ef_search = ${ef}`);
    // grp-* arms are the plan's D2 predicate (one extra OR arm, `$4::uuid[]`); a bound array, never a join to a member table.
    const groupArm = `(d.visibility = 'group' AND d.group_id = ANY($4::uuid[]))`;
    const sql =
      arm === "grp-join"
        ? `SELECT e.id FROM oq5_scale.emb e JOIN oq5_scale.docs d ON d.id = e.doc_id
            WHERE e.tenant_id = $1 AND (d.visibility = 'org' OR d.owner_subject = $3 OR ${groupArm})
            ORDER BY e.embedding <=> $2::vector LIMIT ${OQ5_LIMIT}`
        : arm === "grp-denorm"
          ? `SELECT id FROM oq5_scale.emb d
              WHERE d.tenant_id = $1 AND (d.visibility = 'org' OR d.owner_subject = $3 OR ${groupArm})
              ORDER BY d.embedding <=> $2::vector LIMIT ${OQ5_LIMIT}`
          : arm === "sql-join"
        ? `SELECT e.id FROM oq5_scale.emb e JOIN oq5_scale.docs d ON d.id = e.doc_id
            WHERE e.tenant_id = $1 AND (d.visibility = 'org' OR d.owner_subject = $3)
            ORDER BY e.embedding <=> $2::vector LIMIT ${OQ5_LIMIT}`
        : arm === "sql-denorm"
          ? `SELECT id FROM oq5_scale.emb
              WHERE tenant_id = $1 AND (visibility = 'org' OR owner_subject = $3)
              ORDER BY embedding <=> $2::vector LIMIT ${OQ5_LIMIT}`
          : `SELECT id FROM oq5_scale.emb WHERE tenant_id = $1 AND $3::text IS NOT NULL
              ORDER BY embedding <=> $2::vector LIMIT ${OQ5_LIMIT}`;
    const res = await client.query(sql, arm.startsWith("grp") ? [tenant, vec, OQ5_VIEWER, viewerGroups] : [tenant, vec, OQ5_VIEWER]);
    await client.query("COMMIT");
    return res.rowCount ?? 0;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// G0: latency of the per-request `MemberGroupLookup` query (plan D2 rule 2/3) on scratch tables shaped like the proposed
// accounts."group" / accounts.group_member (D1): 200 groups x 25k members' worth of rows is far past realistic.
async function measureMemberGroupLookup(pool: Pool, sizes: number[], reps: number): Promise<Record<string, unknown>> {
  const tenant = randomUUID();
  await pool.query(`CREATE TABLE oq5_scale.grp (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, name text NOT NULL, source text NOT NULL);
    CREATE TABLE oq5_scale.grp_member (group_id uuid NOT NULL REFERENCES oq5_scale.grp(id) ON DELETE CASCADE, tenant_id uuid NOT NULL,
      user_id uuid NOT NULL, source text NOT NULL, synced_at timestamptz, PRIMARY KEY (group_id, user_id));
    CREATE INDEX grp_member_user ON oq5_scale.grp_member (tenant_id, user_id);`);
  // 2,000 groups in the tenant; 5,000 users each in 0..max(sizes) of them, user u has exactly (u % (max+1)) memberships.
  const max = Math.max(...sizes);
  await pool.query("INSERT INTO oq5_scale.grp SELECT gen_random_uuid(), $1, 'g' || g, CASE WHEN g % 2 = 0 THEN 'local' ELSE 'directory' END FROM generate_series(1, 2000) g", [tenant]);
  await pool.query(
    `INSERT INTO oq5_scale.grp_member
       SELECT g.id, $1, u.id, g.source, CASE WHEN g.source = 'directory' THEN now() END
       FROM (SELECT gen_random_uuid() AS id, n FROM generate_series(1, 5000) n) u
       JOIN LATERAL (SELECT id, source FROM oq5_scale.grp ORDER BY random() LIMIT (u.n % ($2::int + 1))) g ON true`,
    [tenant, max],
  );
  await pool.query("ANALYZE oq5_scale.grp; ANALYZE oq5_scale.grp_member");
  const out: Record<string, unknown> = {};
  for (const n of sizes) {
    const users = (await pool.query("SELECT user_id FROM oq5_scale.grp_member WHERE tenant_id = $1 GROUP BY user_id HAVING count(*) = $2 LIMIT 50", [tenant, n])).rows.map((r) => r.user_id as string);
    if (users.length === 0 && n > 0) {
      out[`memberships${n}`] = "no user with exactly that many memberships";
      continue;
    }
    const probe = n === 0 ? [randomUUID()] : users;
    const ms: number[] = [];
    for (let r = 0; r < reps; r += 1) {
      const t = await timed(() =>
        pool.query(
          `SELECT m.group_id FROM oq5_scale.grp_member m JOIN oq5_scale.grp g ON g.id = m.group_id
            WHERE m.tenant_id = $1 AND m.user_id = $2 AND (m.source = 'local' OR m.synced_at > now() - interval '24 hours')
            ORDER BY m.group_id`,
          [tenant, probe[r % probe.length]!],
        ),
      );
      ms.push(t.ms);
    }
    out[`memberships${n}`] = { p50Ms: percentile(ms, 50), p95Ms: percentile(ms, 95), reps };
  }
  return out;
}

async function runVisibility(pool: Pool, args: ScaleArgs): Promise<number> {
  const efs = args.efSearch.length > 0 ? args.efSearch : [40, 100];
  const tenantIds = Array.from({ length: OQ5_TENANTS }, () => randomUUID());
  const groupPool = Array.from({ length: GROUP_POOL }, () => randomUUID());
  const arms: Oq5Arm[] = ["sql-join", "sql-denorm"];
  const groupArms: Array<{ arm: "grp-join" | "grp-denorm"; n: number }> = args.groups.flatMap((n) => [
    { arm: "grp-join" as const, n },
    { arm: "grp-denorm" as const, n },
  ]);
  let rlsNote = "RLS not measured: no --read-role given";
  if (args.readRole) {
    arms.push("rls-join", "rls-denorm");
    rlsNote = `RLS measured via SET LOCAL ROLE ${args.readRole}`;
  }
  console.info(`dense-arm-scale-check (visibility): ${rlsNote}`);
  await pool.query("DROP SCHEMA IF EXISTS oq5_scale CASCADE");
  try {
    await pool.query(`CREATE SCHEMA oq5_scale;
      CREATE TABLE oq5_scale.docs (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, visibility text NOT NULL, owner_subject text, group_id uuid);
      CREATE TABLE oq5_scale.emb (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), doc_id uuid NOT NULL, tenant_id uuid NOT NULL,
        visibility text NOT NULL, owner_subject text, group_id uuid, embedding vector(${DIMENSIONS}) NOT NULL);`);
    const report: Record<string, unknown> = { rlsNote, privatePct: args.privatePct, owners: args.owners, sizes: [] as unknown[] };
    let seeded = 0;
    for (const size of args.sizes) {
      seeded = await seedOq5(pool, size, seeded, args, tenantIds, groupPool);
      await pool.query("DROP INDEX IF EXISTS oq5_scale.emb_hnsw");
      await pool.query("CREATE INDEX emb_hnsw ON oq5_scale.emb USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)");
      await pool.query("CREATE INDEX IF NOT EXISTS emb_tenant ON oq5_scale.emb (tenant_id)");
      await pool.query("CREATE INDEX IF NOT EXISTS docs_id_tenant ON oq5_scale.docs (tenant_id)");
      await pool.query("CREATE INDEX IF NOT EXISTS docs_group ON oq5_scale.docs (tenant_id, group_id) WHERE group_id IS NOT NULL");
      await pool.query("ANALYZE oq5_scale.emb; ANALYZE oq5_scale.docs");
      if (args.readRole) {
        await pool.query(`GRANT USAGE ON SCHEMA oq5_scale TO ${args.readRole}; GRANT SELECT ON oq5_scale.emb, oq5_scale.docs TO ${args.readRole}`);
        for (const t of ["emb", "docs"]) {
          await pool.query(`ALTER TABLE oq5_scale.${t} ENABLE ROW LEVEL SECURITY; ALTER TABLE oq5_scale.${t} FORCE ROW LEVEL SECURITY`);
          await pool.query(`DROP POLICY IF EXISTS tenant_isolation ON oq5_scale.${t}`);
          await pool.query(`CREATE POLICY tenant_isolation ON oq5_scale.${t} USING (tenant_id = current_setting('app.tenant_id')::uuid)`);
        }
      }
      const queries = Array.from({ length: args.queries }, () => `[${randomUnitVector(DIMENSIONS).join(",")}]`);
      const perArm: Record<string, Record<string, unknown>> = {};
      for (const arm of arms) {
        if (arm.startsWith("rls")) {
          await pool.query("DROP POLICY IF EXISTS vis ON oq5_scale.emb");
          await pool.query(OQ5_POLICY[arm as "rls-join" | "rls-denorm"]);
        }
        for (const ef of efs) {
          const tenant = tenantIds[0]!;
          await oq5Query(pool, arm, args.readRole, tenant, queries[0]!, ef); // warm
          const ms: number[] = [];
          const rows: number[] = [];
          for (let r = 0; r < args.reps; r += 1) {
            const t = await timed(() => oq5Query(pool, arm, args.readRole, tenant, queries[r % queries.length]!, ef));
            ms.push(t.ms);
            rows.push(t.value);
          }
          (perArm[arm] ??= {})[`ef${ef}`] = {
            p50Ms: percentile(ms, 50),
            p95Ms: percentile(ms, 95),
            meanRows: rows.reduce((a, b) => a + b, 0) / rows.length,
            minRows: Math.min(...rows),
          };
        }
        if (arm.startsWith("rls")) {
          await pool.query("DROP POLICY IF EXISTS vis ON oq5_scale.emb");
        }
      }
      if (args.readRole) {
        // The same group predicate, enforced by RLS on a non-superuser role, against grp-denorm (identical SQL predicate, no RLS).
        await pool.query("DROP POLICY IF EXISTS vis ON oq5_scale.emb");
        await pool.query(OQ5_RLS_GROUP_POLICY);
        for (const n of args.groups) {
          for (const ef of efs) {
            const tenant = tenantIds[0]!;
            const viewerGroups = groupPool.slice(0, n);
            await oq5Query(pool, "rls-grp-denorm", args.readRole, tenant, queries[0]!, ef, viewerGroups); // warm
            const ms: number[] = [];
            const rows: number[] = [];
            for (let r = 0; r < args.reps; r += 1) {
              const t = await timed(() => oq5Query(pool, "rls-grp-denorm", args.readRole, tenant, queries[r % queries.length]!, ef, viewerGroups));
              ms.push(t.ms);
              rows.push(t.value);
            }
            (perArm[`rls-grp-denorm-g${n}`] ??= {})[`ef${ef}`] = { p50Ms: percentile(ms, 50), p95Ms: percentile(ms, 95), meanRows: rows.reduce((a, b) => a + b, 0) / rows.length, minRows: Math.min(...rows) };
          }
        }
        await pool.query("DROP POLICY IF EXISTS vis ON oq5_scale.emb");
      }
      for (const { arm, n } of groupArms) {
        for (const ef of efs) {
          const tenant = tenantIds[0]!;
          const viewerGroups = groupPool.slice(0, n);
          await oq5Query(pool, arm, undefined, tenant, queries[0]!, ef, viewerGroups); // warm
          const ms: number[] = [];
          const rows: number[] = [];
          for (let r = 0; r < args.reps; r += 1) {
            const t = await timed(() => oq5Query(pool, arm, undefined, tenant, queries[r % queries.length]!, ef, viewerGroups));
            ms.push(t.ms);
            rows.push(t.value);
          }
          (perArm[`${arm}-g${n}`] ??= {})[`ef${ef}`] = {
            p50Ms: percentile(ms, 50),
            p95Ms: percentile(ms, 95),
            meanRows: rows.reduce((a, b) => a + b, 0) / rows.length,
            minRows: Math.min(...rows),
          };
        }
      }
      (report.sizes as unknown[]).push({ chunks: seeded, limit: OQ5_LIMIT, perArm });
      console.info(JSON.stringify({ chunks: seeded, perArm }, null, 2));
    }
    if (args.groups.length > 0) {
      report.memberGroupLookup = await measureMemberGroupLookup(pool, args.groups, args.reps * 5);
      console.info(JSON.stringify({ memberGroupLookup: report.memberGroupLookup }, null, 2));
    }
    if (args.jsonPath) {
      mkdirSync(path.dirname(args.jsonPath), { recursive: true });
      writeFileSync(args.jsonPath, JSON.stringify(report, null, 2));
    }
    return 0;
  } finally {
    await pool.query("DROP SCHEMA IF EXISTS oq5_scale CASCADE");
  }
}

async function main(): Promise<number> {
  let args: ScaleArgs;
  try {
    args = parseScaleArgs(process.argv.slice(2));
  } catch (error) {
    console.error(
      `dense-arm-scale-check: ${error instanceof Error ? error.message : String(error)}\n` +
        "usage: pnpm run scale:dense-arm -- [--sizes a,b,c] [--reps n] [--queries n] [--ef-search a,b] [--iterative-scan relaxed_order,strict_order] [--visibility [--private-pct n] [--owners n] [--groups 0,1,10,50 [--group-pct n]] [--read-role <role>]] [--json <path>]",
    );
    return 1;
  }
  if (!process.env.POSTGRES_DB || !process.env.POSTGRES_USER) {
    console.error("dense-arm-scale-check: POSTGRES_DB and POSTGRES_USER are required (scratch database only)");
    return 1;
  }
  assertSafeTestPostgres();

  const pool = new Pool({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    connectionTimeoutMillis: 5_000,
  });
  const pools = { default: pool };

  try {
    if (args.visibility) {
      return await runVisibility(pool, args);
    }
    const tenantResolver = new PgTenantResolver(pool);
    const provision = new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) });
    const runID = randomUUID().slice(0, 8);
    const large = (await provision.execute({ key: `dense-scale-large-${runID}`, name: "dense scale large" })).tenant.id;
    const small = (await provision.execute({ key: `dense-scale-small-${runID}`, name: "dense scale small" })).tenant.id;

    const documentStore = new PgDocumentStore(pools, tenantResolver);
    const graph = new AgeGraphStore(pools, tenantResolver);
    // Arm 0 is the shipped statement (no knobs); every other arm goes through
    // PgIndexQuery's options so the knobs-on SQL is what gets measured.
    const arms: Array<{ name: string; q: PgIndexQuery }> = [
      { name: "shipped", q: new PgIndexQuery(pools, tenantResolver, graph) },
      ...args.efSearch.map((ef) => ({
        name: `ef${ef}`,
        q: new PgIndexQuery(pools, tenantResolver, graph, undefined, { efSearch: ef }),
      })),
      ...args.iterativeScan.map((m) => ({
        name: m,
        q: new PgIndexQuery(pools, tenantResolver, graph, undefined, { iterativeScan: m }),
      })),
    ];

    const extversion = (await pool.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'")).rows[0]
      ?.extversion as string | undefined;
    console.info(`dense-arm-scale-check: pgvector extversion=${extversion ?? "NOT INSTALLED"}`);

    let docSeq = 0;
    let seeded = 0;
    const seedTo = async (tenantID: string, target: number, counter: () => number, add: (n: number) => void) => {
      while (counter() < target) {
        await documentStore.writeDocument(tenantID, buildDoc(docSeq++));
        add(CHUNKS_PER_DOC);
      }
    };
    const queries = Array.from({ length: args.queries }, () => randomUnitVector(DIMENSIONS));

    const searchIds = async (
      tenantId: string,
      vector: number[],
      limit: number,
      indexQuery: PgIndexQuery,
    ): Promise<string[]> => {
      const hits = await indexQuery.searchCandidates({
        tenantId,
        viewer: null,
        vector,
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "internal",
        asOf: new Date().toISOString(),
        includeSuperseded: false,
        includeExpired: false,
        limit,
      });
      return hits.map((h) => h.ref.id);
    };

    const exactIds = async (tenantId: string, vector: number[], limit: number): Promise<string[]> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(SET_LOCAL_TENANT_ID_SQL, [tenantId]);
        await client.query("SET LOCAL enable_indexscan = off");
        await client.query("SET LOCAL enable_bitmapscan = off");
        const res = await client.query(
          `SELECT source_id FROM embeddings
            WHERE tenant_id = $1 AND source_type = 'chunk'
            ORDER BY embedding <=> $2::vector LIMIT $3`,
          [tenantId, `[${vector.join(",")}]`, limit],
        );
        await client.query("COMMIT");
        return res.rows.map((r) => r.source_id as string);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };

    const report: Record<string, unknown> = { pgvectorExtversion: extversion, sizes: [] as unknown[] };
    for (const size of args.sizes) {
      await seedTo(large, size, () => seeded, (n) => (seeded += n));
      await pool.query("ANALYZE embeddings");
      console.info(`dense-arm-scale-check: seeded ${seeded} chunks; measuring`);

      const perLimit: Record<string, Record<string, unknown>> = {};
      for (const limit of LIMITS) {
        const exactMs: number[] = [];
        const exacts: string[][] = [];
        for (const q of queries) {
          const exact = await timed(() => exactIds(large, q, limit));
          exactMs.push(exact.ms);
          exacts.push(exact.value);
        }
        for (const arm of arms) {
          await searchIds(large, queries[0]!, limit, arm.q); // warm
          const annMs: number[] = [];
          for (let r = 0; r < args.reps; r += 1) {
            annMs.push((await timed(() => searchIds(large, queries[r % queries.length]!, limit, arm.q))).ms);
          }
          const recalls: number[] = [];
          let short = 0;
          for (const [i, q] of queries.entries()) {
            const ids = await searchIds(large, q, limit, arm.q);
            recalls.push(recallAtExactSize(ids, exacts[i]!));
            if (ids.length < exacts[i]!.length) {
              short += 1;
            }
          }
          (perLimit[arm.name] ??= {})[limit] = {
            annP50Ms: percentile(annMs, 50),
            annP95Ms: percentile(annMs, 95),
            exactP50Ms: percentile(exactMs, 50),
            exactP95Ms: percentile(exactMs, 95),
            recallMean: recalls.reduce((s, x) => s + x, 0) / recalls.length,
            recallMin: Math.min(...recalls),
            shortReturnRate: short / queries.length,
          };
        }
      }
      const sizes = (
        await pool.query(
          `SELECT pg_relation_size('embeddings') AS table_bytes,
                  pg_total_relation_size('embeddings') AS total_bytes,
                  pg_relation_size(to_regclass('idx_embeddings_hnsw')) AS hnsw_bytes`,
        )
      ).rows[0];
      (report.sizes as unknown[]).push({ chunks: seeded, perLimit, sizes });
      console.info(JSON.stringify({ chunks: seeded, perLimit, sizes }, null, 2));
    }

    // Two-tenant shape: one small tenant (one document) inside the large index.
    await documentStore.writeDocument(small, buildDoc(docSeq++));
    const smallCounts: Record<string, Record<string, number>> = {};
    for (const arm of arms) {
      for (const limit of LIMITS) {
        const counts: number[] = [];
        for (const q of queries) {
          counts.push((await searchIds(small, q, limit, arm.q)).length);
        }
        (smallCounts[arm.name] ??= {})[limit] = counts.reduce((s, x) => s + x, 0) / counts.length;
      }
    }
    report.smallTenant = { rows: CHUNKS_PER_DOC, meanReturnedByLimit: smallCounts, largeChunks: seeded };
    console.info(`dense-arm-scale-check: small tenant mean rows returned (of ${CHUNKS_PER_DOC})`, smallCounts);

    if (args.jsonPath) {
      mkdirSync(path.dirname(args.jsonPath), { recursive: true });
      writeFileSync(args.jsonPath, JSON.stringify(report, null, 2));
    }
    return 0;
  } finally {
    await pool.end();
  }
}

function buildDoc(seq: number): DocumentWrite {
  const now = new Date().toISOString();
  return {
    source: "dense-scale-check",
    sourceID: `doc-${seq}`,
    sourceUrl: null,
    title: `scale doc ${seq}`,
    content: `scale doc ${seq}`,
    metadata: { format: "plaintext" },
    chunks: Array.from({ length: CHUNKS_PER_DOC }, (_, i) => ({
      id: randomUUID(),
      content: `scale doc ${seq} chunk ${i}`,
      chunkIndex: i,
      tokenCount: 8,
      metadata: {},
      embedding: randomUnitVector(DIMENSIONS),
      embeddingModel: "synthetic-random-unit",
      factContext: {
        scopes: [],
        scopeSource: "inherited" as const,
        assertedAt: now,
        trustTier: 2 as const,
        sensitivity: "internal" as const,
        epistemicStatus: "stated" as const,
        components: [],
      },
      propositions: [],
    })),
  };
}

// Only run when invoked directly, so the unit test can import the helpers.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error("dense-arm-scale-check: unexpected failure", error);
    process.exitCode = 1;
  }
}

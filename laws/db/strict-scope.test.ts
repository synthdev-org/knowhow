// lexlegis law LS2 (stateful property test, DATABASE-BACKED), plan-rag-gaps-2026-12.md Phase 2 (B2, strict scoping).
// Guards: docs/specs/spec-search.md amendment 2026-12-25 ("Strict scope_mode", "Pagination" cursor binding),
// docs/specs/spec-fact-context.md amendment 2026-12-25; packages/indexing/src/adapters/postgres/pg-index-query.ts
// (STRICT_SCOPE_FILTER_SQL), packages/search/src/app/search.ts (resolveStrictScopes), domain/cursor.ts (strictScopes).
// Invariants: INV-S5, INV-S6, INV-S7, INV-S11.
//
// Model: the REAL Search over the REAL PgIndexQuery and DocumentIngestService on the dedicated test database inside the lexlegis
// pg transaction (rule-testing rule 10; db-support.ts). Fakes only at ports: Embedder (constant vector, so every hit ties and
// the pool order is arbitrary), Reranker, QueryRewriter. The overfetch pool is 8; the corpus can hold more other-scope hits than
// that, so a post-LIMIT filter under-fills. Paths: dense, hybrid (dense + lexical arm), multi-query (extra arms).
// Documents also vary in sensitivity (public..confidential), expiry (effective_until in the past) and supersession, and the
// caller's access level varies, so a strict path that dropped a hard filter would return a hit the oracle forbids. Searches run
// as either tenant.
// Asserted, exactly:
//  S5/S7  every hit of a strict search qualifies on ALL of: own tenant, scope predicate, sensitivity <= access level, not
//         expired, not superseded; never a summary; no hit twice; no hit annotated `other`.
//  S5     paging to the end: when the qualifying set fits the pool (8) the pages return exactly that set; when it exceeds the pool
//         (a flood of qualifying docs) they return at least a full pool of distinct qualifying hits and never end early;
//         per page, nextCursor is present iff more qualifying hits remain (exact when the set fits the pool; otherwise a cursor
//         implies a full page and no cursor implies a full pool was already returned). Wire `has_more` is derived from nextCursor.
//  S6     a cursor is rejected (InvalidCursorError) under other scopes, under non-strict, when minted non-strict and replayed
//         strict, under a different access level (different filter hash) and after an edit; it is ACCEPTED under the same scope
//         set reordered and duplicated; under the switch off the request is a StrictScopeError.
//  S11    strict with empty scopes or the switch off is StrictScopeError, never an unscoped result; at the mcp-server boundary
//         (buildQueryContext) padded, blank, control-character, 101-character tags and more than 20 entries are INVALID_ARGUMENT,
//         at the search boundary (101 characters, 21 entries, empty tag) StrictScopeError; never an empty result list.
// LIMIT: the test DB user normally bypasses RLS (superuser); tenant isolation here is the adapter's explicit tenant predicates.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { expect, it } from "vitest";

import { DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore, PgIndexQuery } from "../../packages/indexing/src/index.ts";
import { InvalidCursorError } from "../../packages/search/src/domain/cursor.ts";
import { QueryPlanner, RuleBasedClassifier } from "../../packages/search/src/domain/query-planner.ts";
import { RankingPolicy } from "../../packages/search/src/domain/ranking-policy.ts";
import type { QueryContext } from "../../packages/search/src/domain/query-context.ts";
import { McpToolError } from "../../packages/mcp-server/src/domain/errors.ts";
import { buildQueryContext } from "../../packages/mcp-server/src/domain/query-context.ts";
import { StrictScopeError } from "../../packages/search/src/app/errors.ts";
import { Search } from "../../packages/search/src/app/search.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureManagementSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

const POOL = 8;
const QUERY = "how does the alpha rollout work";
const HIT_TAGS = ["project:a", "project:b", "group:g", "group:h", "global", "note:r", "note:s", "note:_", "env:prod"];
const CALLER_TAGS = ["project:a", "project:b", "group:g", "global", "note:r", "note:_"];
const PATHS = ["dense", "hybrid", "multi"] as const;
type Path = (typeof PATHS)[number];
const fromMask = (tags: readonly string[], mask: number): string[] => tags.filter((_, i) => (mask >> i) & 1);

// Independent oracle (not the production predicate): the first rule that holds.
function qualifies(hit: string[], caller: string[]): boolean {
  if (hit.length === 0) return true;
  if (hit.some((t) => t.startsWith("note:"))) return hit.some((t) => t.startsWith("note:") && t !== "note:_" && caller.includes(t));
  return hit.includes("global") || hit.some((t) => (t.startsWith("project:") || t.startsWith("group:")) && caller.includes(t));
}

const LEVEL_RANK = { public: 0, internal: 1, restricted: 2, confidential: 3 } as const;
type Level = keyof typeof LEVEL_RANK;
const LEVEL_NAMES = ["public", "internal", "restricted", "confidential"] as const;
/** variant: 0 plain, 1 restricted, 2 confidential, 3 expired, 4 superseded, 5 public. */
interface Doc { n: number; tenant: 0 | 1; scopes: string[]; sens: Level; expired: boolean; superseded: boolean }
const VARIANT_SENS: Level[] = ["internal", "restricted", "confidential", "internal", "internal", "public"];

class PgStrictScopeLaw extends Law {
  tx?: Tx;
  tenants!: [string, string];
  pool!: any;
  ingest!: DocumentIngestService;
  docs: Doc[] = [];
  caller: string[] = ["project:a"];
  level: Level = "internal";
  summaries = 0;
  /** Dense-arm statement shapes observed under iterative scan ("ann" = the HNSW-ordered statement). */
  shapes: string[] = [];
  problems: string[] = [];

  override async beforeRun() {
    this.tx = await openTx();
    this.pool = this.tx.pool as any;
    await ensureManagementSchemas(this.pool);
    this.tenants = [randomUUID(), randomUUID()];
    await insertTenant(this.pool, this.tenants[0], "strict-0");
    await insertTenant(this.pool, this.tenants[1], "strict-1");
    const resolver = new PgTenantResolver(this.pool);
    const pools = { default: this.pool };
    this.ingest = new DocumentIngestService({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 }, markdown: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } } as never),
      enricher: { enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }), extractPropositions: async () => [], extractEntities: async () => ({ entities: [], relationships: [] }) } as never,
      // A document marked "farvec" embeds far from the query, so a nearest-first scan meets the other-scope documents first.
      embedder: { embed: async (t: string) => Array.from({ length: 384 }, (_, i) => (t.includes("farvec") ? -i : i) / 1000), dimensions: 384, model: "fake-v1" },
      tenantResolver: resolver,
      documentStore: new PgDocumentStore(pools, resolver),
      graphStore: { upsertEntities: async () => {} } as never,
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools, resolver),
    });
    this.docs = [];
    this.caller = ["project:a"];
    this.level = "internal";
    this.summaries = 0;
    this.shapes = [];
    this.problems = [];
    await this.seedSummary(0);
    await this.seedSummary(1); // always present, so every strict search has a summary candidate to exclude
  }

  override async afterRun() {
    await this.tx?.rollback();
  }

  given() {}
  override runs() { return 30; }
  override maxActions() { return 22; }

  private search(path: Path, strictEnabled = true, iterative = false): Search {
    const resolver = new PgTenantResolver(this.pool);
    const indexQuery = new PgIndexQuery({ default: this.pool } as never, resolver, {} as never, true, { hybridRetrieval: path === "hybrid", ...(iterative ? { efSearch: 1, iterativeScan: "relaxed_order" as const, onDenseArmOutcome: (o: { shape: string }) => void this.shapes.push(o.shape) } : {}) });
    return new Search({
      embedder: { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-v1" },
      queryRewriter: { hypotheticalAnswer: async () => ({ answer: "alpha rollout", rewrites: path === "multi" ? ["alpha rollout work two", "alpha rollout work three"] : [] }) } as never,
      indexQuery,
      queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
      rankingPolicy: new RankingPolicy(),
      reranker: { model: "fake-reranker", scorePairs: async (_q: string, texts: string[]) => texts.map(() => 0.5) } as never,
      overfetchFactor: 2,
      overfetchFloor: POOL,
      overfetchCap: POOL,
      sourceTypes: ["chunk", "proposition", "summary"], // summaries on: strict must still never return one (they carry no scope tags)
      scopeFeaturesEnabled: strictEnabled,
      ...(path === "multi" ? { multiQueryRewrites: 2 } : {}),
    });
  }

  private ctx(over: Partial<QueryContext> = {}): QueryContext {
    return { tenantId: this.tenants[0], scopes: this.caller, scopeMode: "strict", asOf: "2026-06-01T00:00:00Z", accessLevel: this.level, includeSuperseded: false, ...over };
  }

  /** Independent oracle for the WHOLE strict hit set (scope predicate AND the hard filters). */
  private visible(d: Doc, tenant: number, caller: string[] = this.caller): boolean {
    return d.tenant === tenant && qualifies(d.scopes, caller) && LEVEL_RANK[d.sens] <= LEVEL_RANK[this.level] && !d.expired && !d.superseded;
  }

  private async markVariant(n: number, tenant: number, variant: number) {
    const t = this.tenants[tenant];
    const check = (what: string, r: { rowCount?: number | null }) => void (r.rowCount === 1 || this.problems.push(`${what} of d${n} touched ${r.rowCount} rows (the fixture would be vacuous)`));
    if (variant === 3) check("expiry", await this.pool.query("UPDATE fact_context SET effective_until = '2026-03-01T00:00:00Z' WHERE tenant_id = $1 AND subject_type = 'chunk' AND subject_id IN (SELECT id FROM chunks WHERE tenant_id = $1 AND content LIKE $2)", [t, `% d${n}x%`]));
    if (variant === 4) check("supersession", await this.pool.query("INSERT INTO fact_supersessions (tenant_id, superseding_id, superseded_id, detected_by) SELECT tenant_id, id, id, 'in_text' FROM fact_context WHERE tenant_id = $1 AND subject_type = 'chunk' AND subject_id IN (SELECT id FROM chunks WHERE tenant_id = $1 AND content LIKE $2)", [t, `% d${n}x%`]));
  }

  private async addDoc(scopes: string[], far = false) {
    const n = this.docs.length;
    this.docs.push({ n, tenant: 0, scopes, sens: "internal", expired: false, superseded: false });
    await this.ingest.indexDocument({
      tenantId: this.tenants[0], source: "law", sourceID: `d${n}`, sourceUrl: null, title: `d${n}`, content: `alpha rollout work notes d${n}x${far ? " farvec" : ""}`, format: "plaintext",
      assertedAt: "2026-01-01T00:00:00Z", metadata: {}, contextDefaults: { scopes, trustTier: 2, sensitivity: "internal" },
    });
  }

  private async seedSummary(tenant: number) {
    const id = randomUUID();
    if (tenant === 0) this.summaries++;
    await this.pool.query("INSERT INTO summaries (id, tenant_id, level, content, chunk_ids, metadata) VALUES ($1, $2, 0, $3, ARRAY[]::uuid[], '{\"sensitivity\":\"internal\"}')", [id, this.tenants[tenant], "alpha rollout work summary seed"]);
    await this.pool.query("INSERT INTO embeddings (tenant_id, source_type, source_id, embedding, model) VALUES ($1, 'summary', $2, $3::vector, 'fake-v1')", [this.tenants[tenant], id, `[${Array.from({ length: 384 }, (_, i) => i / 1000).join(",")}]`]);
  }

  actions() {
    return [
      action("ingest", { mask: Gen.int(0, 2 ** HIT_TAGS.length - 1), mask2: Gen.int(0, 2 ** HIT_TAGS.length - 1), untagged: Gen.int(0, 3), other: Gen.int(0, 4), variant: Gen.int(0, 6) }, async ({ mask, mask2, untagged, other, variant }) => {
        const n = this.docs.length;
        const tenant = other === 0 ? 1 : 0;
        const scopes = untagged === 0 ? [] : fromMask(HIT_TAGS, untagged === 1 ? mask & mask2 : mask);
        const v = variant > 5 ? 0 : variant;
        const sens = VARIANT_SENS[v]!;
        this.docs.push({ n, tenant, scopes, sens, expired: v === 3, superseded: v === 4 });
        await this.ingest.indexDocument({
          tenantId: this.tenants[tenant], source: "law", sourceID: `d${n}`, sourceUrl: null, title: `d${n}`, content: `alpha rollout work notes d${n}x`, format: "plaintext",
          assertedAt: "2026-01-01T00:00:00Z", metadata: {}, contextDefaults: { scopes, trustTier: 2, sensitivity: sens },
        });
        await this.markVariant(n, tenant, v);
      }).when(() => this.docs.length < 14),

      // More other-scope hits than the overfetch pool (8): a filter applied after LIMIT starves the page, a pre-LIMIT one does not.
      action("flood", { qualifying: Gen.bool() }, async ({ qualifying }) => {
        // `qualifying`: more QUALIFYING hits than the pool, so paging has to stop at the pool and say so correctly.
        const scopes = qualifying ? ["global"] : ["project:zz"];
        for (let i = 0; i < POOL + 2; i++) {
          const n = this.docs.length;
          this.docs.push({ n, tenant: 0, scopes, sens: "internal", expired: false, superseded: false });
          await this.ingest.indexDocument({
            tenantId: this.tenants[0], source: "law", sourceID: `d${n}`, sourceUrl: null, title: `d${n}`, content: `alpha rollout work notes d${n}x`, format: "plaintext",
            assertedAt: "2026-01-01T00:00:00Z", metadata: {}, contextDefaults: { scopes, trustTier: 2, sensitivity: "internal" },
          });
        }
      }).when(() => this.docs.length < 6),

      // A RAPTOR summary (no scope tags, built from chunks of any scope) with the same vector as every other hit.
      action("seedSummary", {}, async () => this.seedSummary(0)).when(() => this.summaries < 2),

      // Review round 3: with HNSW iterative scan on and a tiny hnsw.max_scan_tuples, a selective strict filter starves the ANN-ordered
      // statement. Strict must use the exact-scan statement, so a rare scope still returns its full qualifying set, each hit once.
      action("rareScopeUnderIterativeScan", { path: Gen.choice(["dense", "hybrid"] as const), rare: Gen.int(1, 3) }, async ({ path, rare }) => {
        const tag = `project:rare${rare}`;
        for (let i = 0; i < 2 * POOL; i++) await this.addDoc(["project:zz"]); // many other-scope neighbours scanned first
        for (let i = 0; i < rare; i++) await this.addDoc([tag], true);
        // The planner would seq-scan this tiny table; force the index so the ANN-ordered shape actually meets max_scan_tuples.
        await this.pool.query("SELECT set_config('hnsw.max_scan_tuples', '2', false), set_config('enable_seqscan', 'off', false), set_config('enable_bitmapscan', 'off', false), set_config('enable_sort', 'off', false)");
        try {
          const out = await this.search(path, true, true).execute(QUERY, this.ctx({ scopes: [tag], accessLevel: "internal" }), { limit: 8 });
          // The starvation itself (hnsw.max_scan_tuples cutting a nearest-first scan short) does not reproduce on this small table, so the
          // statement shape is pinned too: strict must run the exact-scan statement even with iterative scan configured.
          if (this.shapes.length === 0 || this.shapes.some((x) => x === "ann")) this.problems.push(`${path} iterative scan: strict ran the ANN-ordered statement (${JSON.stringify(this.shapes)})`);
          this.shapes = [];
          const want = this.docs.filter((d) => d.tenant === 0 && d.scopes.includes(tag)).map((d) => d.n).sort();
          const got = out.results.map((r) => Number(/d(\d+)x/.exec(r.content)?.[1])).sort();
          if (JSON.stringify(got) !== JSON.stringify(want)) this.problems.push(`${path} iterative scan: rare scope ${tag} returned ${JSON.stringify(got)}, qualifying ${JSON.stringify(want)}`);
        } finally {
          await this.pool.query("SELECT set_config('hnsw.max_scan_tuples', '20000', false), set_config('enable_seqscan', 'on', false), set_config('enable_bitmapscan', 'on', false), set_config('enable_sort', 'on', false)");
        }
      }).when(() => this.docs.length === 0 && this.summaries >= 1),

      action("setCaller", { mask: Gen.int(0, 2 ** CALLER_TAGS.length - 1) }, ({ mask }) => void (this.caller = fromMask(CALLER_TAGS, mask))),

      action("setAccessLevel", { level: Gen.choice([...LEVEL_NAMES]) }, ({ level }) => void (this.level = level)),

      action("strictToTheEnd", { path: Gen.choice([...PATHS]), limit: Gen.int(1, 4), t: Gen.int(0, 1) }, async ({ path, limit, t }) => {
        if (this.caller.length === 0) return;
        const search = this.search(path);
        const qualifying = new Set(this.docs.filter((d) => this.visible(d, t)).map((d) => d.n));
        const seen: number[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const out = await search.execute(QUERY, this.ctx({ tenantId: this.tenants[t]! }), { limit, ...(cursor !== undefined ? { cursor } : {}) });
          for (const r of out.results) {
            if (r.content.includes("summary seed")) this.problems.push(`${path}: a summary was returned in strict mode`);
            const n = Number(/d(\d+)x/.exec(r.content)?.[1]);
            const doc = this.docs.find((d) => d.n === n);
            if (!doc) this.problems.push(`${path}: unknown hit ${r.content}`);
            else if (!this.visible(doc, t)) this.problems.push(`${path}: d${n} (tenant ${doc.tenant}, ${JSON.stringify(doc.scopes)}, ${doc.sens}${doc.expired ? ", expired" : ""}${doc.superseded ? ", superseded" : ""}) returned to tenant ${t} caller ${JSON.stringify(this.caller)} at ${this.level}`);
            if (r.scopeMatch === "other") this.problems.push(`${path}: a hit annotated other came back strict`);
            seen.push(n);
          }
          // has_more is derived from nextCursor: it must be present iff more qualifying hits remain.
          if (out.nextCursor !== undefined && out.results.length !== limit) this.problems.push(`${path}: a cursor on a short page (${out.results.length} < ${limit})`);
          if (qualifying.size <= POOL) {
            const remaining = qualifying.size - seen.length;
            if ((out.nextCursor !== undefined) !== remaining > 0) this.problems.push(`${path}: has_more ${out.nextCursor !== undefined} with ${remaining} qualifying hits remaining`);
          } else if (out.nextCursor === undefined && seen.length < POOL) {
            this.problems.push(`${path}: paging ended after ${seen.length} hits with ${qualifying.size} qualifying (pool ${POOL})`);
          }
          cursor = out.nextCursor;
          pages++;
        } while (cursor !== undefined && pages < 20);
        if (new Set(seen).size !== seen.length) this.problems.push(`${path}: a hit was returned twice (${seen.join(",")})`);
        if (cursor !== undefined) this.problems.push(`${path}: paging did not end`);
        if (qualifying.size <= POOL && !(seen.length === qualifying.size && seen.every((n) => qualifying.has(n)))) {
          this.problems.push(`${path}: paged ${JSON.stringify(seen.sort())}, qualifying ${JSON.stringify([...qualifying].sort())} (tenant ${t}, caller ${JSON.stringify(this.caller)}, level ${this.level}, limit ${limit})`);
        }
      }),

      action("tamperWithCursor", { path: Gen.choice([...PATHS]) }, async ({ path }) => {
        if (this.caller.length === 0) return;
        const search = this.search(path);
        const first = await search.execute(QUERY, this.ctx(), { limit: 1 });
        const expectRejected = async (what: string, run: () => Promise<unknown>, kind: new (...a: never[]) => Error = InvalidCursorError) => {
          try {
            await run();
            this.problems.push(`${path}: cursor accepted ${what}`);
          } catch (error) {
            if (!(error instanceof kind)) this.problems.push(`${path}: ${what} threw ${String(error)}`);
          }
        };
        // A NON-strict cursor (same caller scopes, no scope_mode) must not replay under strict.
        const plain = await search.execute(QUERY, this.ctx({ scopeMode: undefined }), { limit: 1 });
        if (plain.nextCursor !== undefined) await expectRejected("minted non-strict, replayed strict", () => search.execute(QUERY, this.ctx(), { limit: 1, cursor: plain.nextCursor }));
        if (first.nextCursor === undefined) return;
        await expectRejected("under other scopes", () => search.execute(QUERY, this.ctx({ scopes: [...this.caller, "project:zzz"] }), { limit: 1, cursor: first.nextCursor }));
        await expectRejected("under non-strict", () => search.execute(QUERY, this.ctx({ scopeMode: undefined }), { limit: 1, cursor: first.nextCursor }));
        // A valid cursor under a different filter hash (here the access level) is rejected, not silently re-scoped.
        await expectRejected("under another access level", () => search.execute(QUERY, this.ctx({ accessLevel: this.level === "confidential" ? "public" : "confidential" }), { limit: 1, cursor: first.nextCursor }));
        const raw = Buffer.from(first.nextCursor, "base64url");
        raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff;
        await expectRejected("after an edit", () => search.execute(QUERY, this.ctx(), { limit: 1, cursor: raw.toString("base64url") }));
        // The same scope SET, reordered and duplicated, is the same filter: ACCEPTED.
        try {
          await search.execute(QUERY, this.ctx({ scopes: [...this.caller].reverse().concat(this.caller[0]!) }), { limit: 1, cursor: first.nextCursor });
        } catch (error) {
          this.problems.push(`${path}: the same scope set reordered/duplicated was rejected (${String(error)})`);
        }
        // Switch off: the strict request fails closed before the cursor is even read.
        await expectRejected("with the switch off", () => this.search(path, false).execute(QUERY, this.ctx(), { limit: 1, cursor: first.nextCursor }), StrictScopeError);
      }),

      // S11 at both boundaries: a strict request whose tag set is malformed is INVALID_ARGUMENT / StrictScopeError, never an empty page.
      action("invalidStrictScopes", { kind: Gen.int(0, 6) }, async ({ kind }) => {
        const bad: string[][] = [
          [" project:a"], ["project:a "], ["   "], ["project:\u0000a"], ["project:\u007fa"], [`project:${"x".repeat(93)}`], Array.from({ length: 21 }, (_, i) => `project:p${i}`),
        ];
        const scopes = bad[kind]!;
        let threw: unknown;
        try {
          buildQueryContext({ tenantId: this.tenants[0], accessLevel: this.level }, { scopes, scope_mode: "strict" });
        } catch (error) {
          threw = error;
        }
        if (!(threw instanceof McpToolError) || threw.code !== "INVALID_ARGUMENT") this.problems.push(`buildQueryContext(strict, ${JSON.stringify(scopes).slice(0, 60)}) did not give INVALID_ARGUMENT: ${String(threw)}`);
        // The same tags WITHOUT strict are accepted (the caps are strict-only), so non-strict behaviour is unchanged.
        try {
          buildQueryContext({ tenantId: this.tenants[0], accessLevel: this.level }, { scopes });
        } catch (error) {
          this.problems.push(`non-strict ${JSON.stringify(scopes).slice(0, 40)} was rejected: ${String(error)}`);
        }
        // The Search boundary independently refuses what it can see (empty entry, 101+ characters, 21+ entries).
        const searchLevel = kind >= 5 ? scopes : kind === 2 ? [""] : undefined;
        if (searchLevel !== undefined) {
          try {
            const out = await this.search("dense").execute(QUERY, this.ctx({ scopes: searchLevel }), { limit: 3 });
            this.problems.push(`Search answered a malformed strict set with ${out.results.length} results`);
          } catch (error) {
            if (!(error instanceof StrictScopeError)) this.problems.push(`Search threw ${String(error)} for a malformed strict set`);
          }
        }
      }),

      action("failClosed", { path: Gen.choice([...PATHS]), reason: Gen.choice(["off", "empty"] as const) }, async ({ path, reason }) => {
        const search = this.search(path, reason !== "off");
        const ctx = reason === "off" ? this.ctx({ scopes: ["project:a"] }) : this.ctx({ scopes: [] });
        try {
          const out = await search.execute(QUERY, ctx, { limit: 3 });
          this.problems.push(`${path}: strict (${reason}) was answered with ${out.results.length} results instead of rejected`);
        } catch (error) {
          if (!(error instanceof StrictScopeError)) this.problems.push(`${path}: strict (${reason}) threw ${String(error)}`);
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 4).join(" | "));
  }
}

const gate = testDatabaseGate();
// Convention (every DB law in laws/db/): a non-test database registers a visible skipped test, and `just test-laws` always sets POSTGRES_DB=knowhow_test.
if (gate.ok) {
  lawTest(() => new PgStrictScopeLaw());
} else {
  it.skip(`strict scope law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {
    expect(gate.reason).toBeTruthy();
  });
}

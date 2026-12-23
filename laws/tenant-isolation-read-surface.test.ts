// lexlegis law (stateful property test), DATABASE-BACKED: tenant isolation of the whole READ surface
// (spec-tenancy.md; spec-search.md "Inventory port"; docs/rules/architecture.md rules 7/11). Real Search, GetRef,
// GetRelated and the five Inventory use cases (what wiki/ reads through) over the REAL PgIndexQuery; content is
// ingested through the REAL PgDocumentStore (documents/chunks/propositions/embeddings/fact_context). Summaries,
// entities, links and communities are seeded with plain SQL (their producers need Apache AGE / RAPTOR, out of scope
// here). Fakes only at ports: Embedder (constant vector), QueryRewriter, Reranker, TenantResolver.
//
// Model: ids are minted per tenant (documents, chunks, propositions, summaries, entities, links, communities) and
// recorded in own[tenant]. Tenants A and B ingest interleaved in a random order, with entity names deliberately
// SHARED across the two tenants so a by-name lookup is a real cross-tenant probe. After every read, as either tenant
// and at a random access level:
//  - search / include_related / fetch / related / depth-1 neighbors / the five inventory lists return ONLY ids in
//    the reader's own set (a foreign or unknown id anywhere in the payload is a leak);
//  - fetching the OTHER tenant's id (document/chunk/proposition/summary) is NOT_FOUND, as is resolving the other
//    tenant's entity by id; resolving a shared name yields the reader's own entity;
//  - liveness guard (so the law cannot pass vacuously): a tenant with a readable chunk gets a non-empty search.
// LIMITS: the test DB user normally bypasses RLS (superuser), so isolation here is the adapters' explicit
// `tenant_id = $N` predicates, not the RLS policy (rule 10 role-based RLS proofs live in the integration suites).
// Depth > 1 graph traversal goes through AGE and is not exercised. Sequential only.
//
// Runs only against a dedicated test database (rule-testing rule 10): see db/db-support.ts.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { PgDocumentStore, PgIndexQuery, type Sensitivity, type TenantPoolMap } from "@knowhow/indexing";
import {
  GetRef,
  GetRelated,
  ListCommunities,
  ListDocuments,
  ListEntities,
  ListLinks,
  ListSummaries,
  NOT_FOUND,
  Search,
  RankingPolicy,
  QueryPlanner,
  type QueryContext,
} from "@knowhow/search";
import { openTx, testDatabaseGate } from "./db/db-support.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEXING_MIGRATIONS = path.join(HERE, "../packages/indexing/src/adapters/postgres/migrations");
// Every shipped indexing migration, applied verbatim.
const MIGRATIONS = readdirSync(INDEXING_MIGRATIONS).filter((f) => f.endsWith(".sql")).sort(); // every shipped migration

const LEVELS: Sensitivity[] = ["public", "internal", "restricted", "confidential"];
const ASOF = "2026-06-01T00:00:00Z";
const QUERY = "IndexQuery.searchCandidates()";
const SHARED_NAMES = ["shared-alpha", "shared-beta", "shared-gamma"]; // same names in BOTH tenants
const VECTOR = Array.from({ length: 384 }, (_, i) => (i + 1) / 1000); // one vector for everything: every row matches every query
const VECTOR_SQL = `[${VECTOR.join(",")}]`;

interface Owned {
  documents: Set<string>;
  chunks: Set<string>;
  propositions: Set<string>;
  summaries: Set<string>;
  entities: Map<string, string>; // name -> id
  links: Set<string>;
  communities: Set<string>;
  readableChunks: Map<string, Sensitivity>; // chunk id -> sensitivity
  chunkLinks: Array<{ chunk: string; sens: Sensitivity }>; // chunk -> entity links (what include_related / relatedEntitiesFor read)
}
const emptyOwned = (): Owned => ({
  documents: new Set(),
  chunks: new Set(),
  propositions: new Set(),
  summaries: new Set(),
  entities: new Map(),
  links: new Set(),
  communities: new Set(),
  readableChunks: new Map(),
  chunkLinks: [],
});
const allIds = (o: Owned): Set<string> =>
  new Set([...o.documents, ...o.chunks, ...o.propositions, ...o.summaries, ...o.entities.values(), ...o.links, ...o.communities]);
const rank = (s: Sensitivity) => LEVELS.indexOf(s);

class TenantIsolationReadSurfaceLaw extends Law {
  tx?: Tx;
  pool: any;
  tenants: string[] = [];
  own: Owned[] = [];
  problems: string[] = [];
  n = 0;
  search!: Search;
  getRef!: GetRef;
  getRelated!: GetRelated;
  indexQuery!: PgIndexQuery;
  docStore!: PgDocumentStore;
  lists!: {
    documents: ListDocuments;
    entities: ListEntities;
    summaries: ListSummaries;
    communities: ListCommunities;
    links: ListLinks;
  };

  override async beforeRun() {
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    this.pool = pool;
    await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
    const { rows } = await pool.query("SELECT to_regclass('public.documents') IS NULL AS missing");
    if (rows[0].missing) for (const f of MIGRATIONS) await pool.query(readFileSync(path.join(INDEXING_MIGRATIONS, f), "utf-8"));
    this.tenants = [randomUUID(), randomUUID()];
    this.own = [emptyOwned(), emptyOwned()];
    this.problems = [];

    const pools = { default: pool } as unknown as TenantPoolMap;
    const tenantResolver = { resolve: async () => ({ ok: true as const, dbTarget: null }) } as any;
    this.docStore = new PgDocumentStore(pools, tenantResolver);
    this.indexQuery = new PgIndexQuery(pools, tenantResolver, {
      upsertEntities: async () => {
        throw new Error("upsertEntities is never reached by reads");
      },
      detectCommunities: async () => {
        throw new Error("detectCommunities is never reached by reads");
      },
      traverse: async () => {
        throw new Error("traverse (depth > 1, AGE) is outside this law");
      },
    } as any);
    this.search = new Search({
      embedder: { embed: async () => VECTOR, dimensions: 384, model: "fake" },
      queryRewriter: { hypotheticalAnswer: async () => ({ answer: "unused" }) },
      indexQuery: this.indexQuery,
      queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
      rankingPolicy: new RankingPolicy(),
      reranker: { model: "fake", scorePairs: async (_q: string, t: string[]) => t.map(() => 0) },
      rerankEnabled: false,
    } as any);
    this.getRef = new GetRef({ indexQuery: this.indexQuery });
    this.getRelated = new GetRelated({ indexQuery: this.indexQuery });
    this.lists = {
      documents: new ListDocuments({ indexQuery: this.indexQuery }),
      entities: new ListEntities({ indexQuery: this.indexQuery }),
      summaries: new ListSummaries({ indexQuery: this.indexQuery }),
      communities: new ListCommunities({ indexQuery: this.indexQuery }),
      links: new ListLinks({ indexQuery: this.indexQuery }),
    };
  }

  override async afterRun() {
    await this.tx?.rollback();
  }

  override runs() {
    return 15;
  }
  override maxActions() {
    return 14;
  }

  given() {}

  private ctx(t: number, level: Sensitivity): QueryContext {
    return { tenantId: this.tenants[t]!, scopes: ["global"], asOf: ASOF, accessLevel: level, includeSuperseded: true, includeExpired: true };
  }

  /** Every id in `ids` must belong to tenant `t`. */
  private expectOwn(label: string, t: number, ids: Iterable<string>) {
    const mine = allIds(this.own[t]!);
    for (const id of ids) if (!mine.has(id)) this.problems.push(`${label} as tenant #${t} returned ${id}, which tenant #${t} does not own`);
  }

  private async safely<T>(label: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (e) {
      this.problems.push(`${label} threw ${String(e)}`);
      return undefined;
    }
  }

  actions() {
    const ten = { t: Gen.int(0, 1) };
    const lvl = { level: Gen.choice(LEVELS) };
    return [
      // Ingest through the real PgDocumentStore: one document, 1-2 chunks, optionally a proposition each.
      action("ingestDocument", { ...ten, chunks: Gen.int(1, 2), props: Gen.bool(), sens: Gen.choice(LEVELS) }, async ({ t, chunks, props, sens }) => {
        const tenant = this.tenants[t]!;
        const sourceID = `doc-${this.n++}`;
        const fc = (sensitivity: Sensitivity) => ({
          scopes: ["global"],
          scopeSource: "inherited" as const,
          assertedAt: "2026-01-01T00:00:00Z",
          trustTier: 2 as const,
          sensitivity,
          epistemicStatus: "stated" as const,
          components: [],
        });
        const chunkWrites = Array.from({ length: chunks }, (_, i) => {
          const id = randomUUID();
          const content = `tenant ${t} ${sourceID} chunk ${i}`;
          return {
            id,
            content,
            chunkIndex: i,
            tokenCount: 5,
            metadata: {},
            embedding: VECTOR,
            embeddingModel: "fake",
            factContext: fc(sens),
            propositions: props
              ? [{ id: randomUUID(), content: `tenant ${t} ${sourceID} fact ${i}`, embedding: VECTOR, embeddingModel: "fake", factContext: fc(sens) }]
              : [],
          };
        });
        await this.docStore.writeDocument(tenant, {
          source: "law",
          sourceID,
          sourceUrl: null,
          title: `title ${sourceID}`,
          content: chunkWrites.map((c) => c.content).join("\n"),
          metadata: { format: "markdown" },
          chunks: chunkWrites,
        });
        const { rows } = await this.pool.query("SELECT id FROM documents WHERE tenant_id = $1 AND source = 'law' AND source_id = $2", [tenant, sourceID]);
        const o = this.own[t]!;
        o.documents.add(rows[0].id);
        for (const c of chunkWrites) {
          o.chunks.add(c.id);
          o.readableChunks.set(c.id, sens);
          for (const p of c.propositions) o.propositions.add(p.id);
        }
      }),

      // Summary over the tenant's own chunks (embedded, so it is a search candidate too).
      action("seedSummary", { ...ten, sens: Gen.choice(LEVELS) }, async ({ t, sens }) => {
        const tenant = this.tenants[t]!;
        const o = this.own[t]!;
        const { rows } = await this.pool.query(
          "INSERT INTO summaries (tenant_id, level, content, chunk_ids, metadata) VALUES ($1, 1, $2, $3::uuid[], $4::jsonb) RETURNING id",
          [tenant, `tenant ${t} summary ${this.n++}`, [...o.chunks], JSON.stringify({ sensitivity: sens })],
        );
        await this.pool.query("INSERT INTO embeddings (tenant_id, source_type, source_id, embedding, model) VALUES ($1, 'summary', $2, $3, 'fake')", [tenant, rows[0].id, VECTOR_SQL]);
        o.summaries.add(rows[0].id);
      }),

      // Entity with a name SHARED across tenants, and a link to another own entity.
      action("seedEntity", { ...ten, name: Gen.choice(SHARED_NAMES), sens: Gen.choice(LEVELS) }, async ({ t, name, sens }) => {
        const tenant = this.tenants[t]!;
        const o = this.own[t]!;
        if (o.entities.has(name)) return; // UNIQUE (tenant_id, type, name)
        const { rows } = await this.pool.query(
          "INSERT INTO entities (tenant_id, type, name, metadata) VALUES ($1, 'concept', $2, $3::jsonb) RETURNING id",
          [tenant, name, JSON.stringify({ sourceSensitivity: sens })],
        );
        const id = rows[0].id as string;
        for (const other of o.entities.values()) {
          const link = await this.pool.query(
            "INSERT INTO links (tenant_id, from_type, from_id, to_type, to_id, rel, weight) VALUES ($1, 'entity', $2, 'entity', $3, 'relates_to', 1) RETURNING id",
            [tenant, id, other],
          );
          await this.pool.query(
            "INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at) VALUES ($1, 'link', $2, 'public', '2026-01-01T00:00:00Z')",
            [tenant, link.rows[0].id],
          );
          o.links.add(link.rows[0].id);
        }
        // chunk -> entity link: the ONLY shape relatedEntitiesFor / search include_related read. Without it those
        // probes would always see zero edges and the law could not notice a missing tenant predicate there.
        const chunk = [...o.chunks][this.n++ % Math.max(o.chunks.size, 1)];
        if (chunk) {
          const link = await this.pool.query(
            "INSERT INTO links (tenant_id, from_type, from_id, to_type, to_id, rel, weight) VALUES ($1, 'chunk', $2, 'entity', $3, 'mentions', 1) RETURNING id",
            [tenant, chunk, id],
          );
          await this.pool.query(
            "INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at) VALUES ($1, 'link', $2, $3, '2026-01-01T00:00:00Z')",
            [tenant, link.rows[0].id, sens],
          );
          o.links.add(link.rows[0].id);
          o.chunkLinks.push({ chunk, sens });
        }
        o.entities.set(name, id);
      }),

      action("seedCommunity", { ...ten, sens: Gen.choice(LEVELS) }, async ({ t, sens }) => {
        const o = this.own[t]!;
        const { rows } = await this.pool.query(
          "INSERT INTO communities (tenant_id, level, community_id, title, content, entity_ids, metadata) VALUES ($1, 0, $2, $3, $4, $5, $6::jsonb) RETURNING id",
          [this.tenants[t], `community-${randomUUID()}`, `title ${this.n}`, `tenant ${t} community ${this.n++}`, [...o.entities.values()], JSON.stringify({ sensitivity: sens })],
        );
        o.communities.add(rows[0].id);
      }),

      // Search (+ include_related) as one tenant: only own ids come back, and a tenant with a readable chunk is not blind.
      action("search", { ...ten, ...lvl }, async ({ t, level }) => {
        const res = await this.safely("search", () => this.search.execute(QUERY, this.ctx(t, level), { limit: 100, includeRelated: true }));
        if (!res) return;
        this.expectOwn("search", t, res.results.map((r) => r.ref.id));
        this.expectOwn("search related", t, res.results.flatMap((r) => (r.relatedEntities ?? []).map((e) => e.entity.id)));
        const readable = [...this.own[t]!.readableChunks.values()].some((s) => rank(s) <= rank(level));
        if (readable && res.results.length === 0) this.problems.push(`search as tenant #${t} at ${level} found nothing although it has a readable chunk`);
      }),

      // Fetch (GetRef): own ids resolve to own content; the other tenant's ids are NOT_FOUND.
      action("fetch", { ...ten, ...lvl, pick: Gen.int(0, 1000) }, async ({ t, level, pick }) => {
        const ctx = this.ctx(t, level);
        const refs = (o: Owned) => [
          ...[...o.documents].map((id) => `doc:${id}`),
          ...[...o.chunks].map((id) => `chunk:${id}`),
          ...[...o.propositions].map((id) => `prop:${id}`),
          ...[...o.summaries].map((id) => `summary:${id}`),
        ];
        const foreign = refs(this.own[1 - t]!);
        if (foreign.length > 0) {
          const ref = foreign[pick % foreign.length]!;
          const got = await this.safely(`fetch ${ref}`, () => this.getRef.execute(ref, ctx));
          if (got !== undefined && got !== NOT_FOUND) this.problems.push(`tenant #${t} fetched ${ref}, which belongs to tenant #${1 - t}`);
        }
        const mine = refs(this.own[t]!);
        if (mine.length > 0) {
          const ref = mine[pick % mine.length]!;
          const got: any = await this.safely(`fetch ${ref}`, () => this.getRef.execute(ref, ctx));
          if (got && got !== NOT_FOUND) {
            this.expectOwn("fetch", t, [got.ref.id, ...(got.memberRefs ?? []).map((m: { id: string }) => m.id)]);
          }
        }
      }),

      // Related: foreign entity id is NOT_FOUND; a SHARED name resolves to the reader's own entity; neighbors stay own.
      action("related", { ...ten, ...lvl, name: Gen.choice(SHARED_NAMES) }, async ({ t, level, name }) => {
        const ctx = this.ctx(t, level);
        const foreignId = this.own[1 - t]!.entities.get(name);
        if (foreignId) {
          const got = await this.safely(`related entity:${foreignId}`, () => this.getRelated.execute(`entity:${foreignId}`, undefined, 1, undefined, ctx));
          if (got !== undefined && got !== NOT_FOUND) this.problems.push(`tenant #${t} resolved tenant #${1 - t}'s entity ${foreignId}`);
        }
        const mine = this.own[t]!.entities.get(name);
        const byName: any = await this.safely(`related ${name}`, () => this.getRelated.execute(name, undefined, 1, undefined, ctx));
        if (byName && byName !== NOT_FOUND && "entity" in byName) {
          if (mine && byName.entity.id !== mine) this.problems.push(`shared name "${name}" as tenant #${t} resolved ${byName.entity.id}, not its own ${mine}`);
          this.expectOwn("related", t, [byName.entity.id, ...byName.related.map((e: { entity: { id: string } }) => e.entity.id)]);
        }
        // Batched include_related lookup keyed by refs, including the OTHER tenant's chunk ids.
        const refs = [...[...this.own[0]!.chunks].slice(0, 10), ...[...this.own[1]!.chunks].slice(0, 10)].map((id) => ({ type: "chunk" as const, id }));
        const rel = await this.safely("relatedEntitiesFor", () => this.indexQuery.relatedEntitiesFor({ tenantId: this.tenants[t]!, refs, accessLevel: level }));
        if (rel) {
          for (const [key, edges] of Object.entries(rel)) {
            if (!this.own[t]!.chunks.has(key) && edges.length > 0) this.problems.push(`relatedEntitiesFor as tenant #${t} gave edges for foreign chunk ${key}`);
            this.expectOwn("relatedEntitiesFor", t, edges.map((e) => e.entity.id));
          }
          // liveness: an own chunk linked at or below the reader's level must yield an edge (else the probe above is vacuous)
          const visible = this.own[t]!.chunkLinks.filter((l) => rank(l.sens) <= rank(level) && refs.some((r) => r.id === l.chunk));
          for (const l of visible) if (!(rel[l.chunk]?.length)) this.problems.push(`relatedEntitiesFor as tenant #${t} at ${level} missed the edge of own chunk ${l.chunk}`);
        }
      }),

      // Wiki's read surface: the five inventory lists (paged to exhaustion) only ever show the reader's own rows.
      action("inventory", { ...ten, ...lvl }, async ({ t, level }) => {
        const ctx = this.ctx(t, level);
        const drain = async <T>(label: string, list: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>, ids: (item: T) => string[]) => {
          let cursor: string | undefined;
          for (let page = 0; page < 20; page++) {
            const res = await this.safely(label, () => list(cursor));
            if (!res) return;
            this.expectOwn(label, t, res.items.flatMap(ids));
            if (!res.nextCursor) return;
            cursor = res.nextCursor;
          }
        };
        const opts = (cursor?: string) => ({ limit: 5, ...(cursor ? { cursor } : {}) });
        await drain("listDocuments", (c) => this.lists.documents.execute(ctx, opts(c)), (d) => [d.id]);
        await drain("listEntities", (c) => this.lists.entities.execute(ctx, opts(c)), (e) => [e.id]);
        await drain("listSummaries", (c) => this.lists.summaries.execute(ctx, opts(c)), (s) => [s.id, ...s.chunkIDs]);
        await drain("listCommunities", (c) => this.lists.communities.execute(ctx, opts(c)), (m) => [m.id, ...m.entityIDs]);
        await drain("listLinks", (c) => this.lists.links.execute(ctx, opts(c)), (l) => [l.id, l.fromRef.id, l.toRef.id]);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 5).join(" | "));
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new TenantIsolationReadSurfaceLaw());
} else {
  it.skip(`tenant_isolation_read_surface law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}

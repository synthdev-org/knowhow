// lexlegis law, DATABASE-BACKED: delete propagation (docs/specs/spec-indexing.md "Connector-driven deletion").
// Invariant: after a document is deleted (DeleteDocument, which the sweep also calls) nothing derived ONLY from it remains --
// chunks, propositions, embeddings, fact_context, RAPTOR summaries, entities / entity provenance / links -- anything derived
// from a surviving document is untouched, and retrying the delete is an idempotent no-op.
// Real DeleteDocument + PgDocumentStore + PgTenantResolver over the real migrations (db-support.ts, rule-testing rule 10: only a
// dedicated test database, everything inside the lexlegis outer transaction and rolled back). Derived rows (summaries,
// entities, entity_documents, links) are seeded by raw SQL because their writers (RAPTOR/AGE builders) need an LLM.
//
// By design (spec-indexing.md O2, accepted): summaries / entities / links are batch aggregates that may outlive deleted
// members until the next RAPTOR / community run, so the law does NOT require their removal on delete.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { afterAll, expect, it } from "vitest";

import { DeleteDocument } from "../packages/indexing/src/app/delete-document.ts";
import type { DocumentWrite } from "../packages/indexing/src/domain/dtos.ts";
import { PgDocumentStore } from "../packages/indexing/src/adapters/postgres/pg-document-store.ts";
import { PgTenantResolver } from "../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureManagementSchemas, insertTenant, openTx, testDatabaseGate } from "./db/db-support.ts";

const SOURCE = "law-delete";
// "note-*" docs are agent-notes documents (source "agent-notes", container-qualified source_id), deleted by a forget exactly like any other source.
const DOCS = ["d0", "d1", "d2", "note-a", "note-b"] as const;
type Doc = (typeof DOCS)[number];
const sourceOf = (doc: Doc): string => (doc.startsWith("note-") ? "agent-notes" : SOURCE);
const sourceIdOf = (doc: Doc): string => (doc.startsWith("note-") ? `agent-notes:${doc}` : doc);
const EMBEDDING = Array.from({ length: 384 }, (_, i) => i / 1000);
const LEVELS = ["public", "internal", "restricted", "confidential"] as const;
const factOf = (sensitivity: (typeof LEVELS)[number]) => ({ scopes: ["global"], scopeSource: "inherited" as const, assertedAt: "2026-01-01T00:00:00Z", trustTier: 2 as const, sensitivity, epistemicStatus: "stated" as const, components: [] as string[] });

// Liveness (a law that never deletes, or never deletes a note document, would pass vacuously): ids proven absent after a delete,
// of which the ones belonging to agent-notes documents, and runs where a bystander tenant's rows were verified intact.
const live = { staleChecked: 0, staleNotes: 0, survivorsChecked: 0, runs: 0 };

interface Seed {
  tag: string;
  docs: Doc[];
  deleted: Set<Doc>; // seed docs deleted since the seed was created
}

type Pool = { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> };

class DeletePropagationLaw extends Law {
  tx?: Tx;
  pool!: Pool;
  tenant = "";
  other = ""; // bystander tenant holding the SAME source/doc ids: deleting in `tenant` must never touch it
  bystander: string[] = [];
  store!: PgDocumentStore;
  del!: DeleteDocument;
  present = new Map<Doc, { chunks: string[]; props: string[] }>();
  everIds = new Map<Doc, Set<string>>();
  seeds: Seed[] = [];
  errors: string[] = [];

  override runs() {
    return 25;
  }
  override maxActions() {
    return 25;
  }

  async given() {
    this.tx = await openTx();
    this.pool = this.tx.pool as unknown as Pool;
    await ensureManagementSchemas(this.pool);
    await this.pool.query("CREATE EXTENSION IF NOT EXISTS vector");
    this.tenant = randomUUID();
    this.other = randomUUID();
    await insertTenant(this.pool, this.tenant, "delete-prop");
    await insertTenant(this.pool, this.other, "delete-prop-other");
    const tenantResolver = new PgTenantResolver(this.pool as never);
    this.store = new PgDocumentStore({ default: this.pool } as never, tenantResolver);
    this.del = new DeleteDocument({ tenantResolver, documentStore: this.store });
    this.present = new Map();
    this.everIds = new Map(DOCS.map((d) => [d, new Set<string>()]));
    this.seeds = [];
    this.errors = [];
    this.bystander = [];
    for (const d of DOCS) this.bystander.push(...(await this.writeFor(this.other, d, 2, true, "restricted")).ids);
  }

  override async afterRun() {
    await this.tx?.rollback();
  }

  private async docRowId(doc: Doc): Promise<string | undefined> {
    const { rows } = await this.pool.query("SELECT id FROM documents WHERE tenant_id = $1 AND source = $2 AND source_id = $3", [this.tenant, sourceOf(doc), sourceIdOf(doc)]);
    return rows[0]?.id;
  }

  private async write(doc: Doc, nChunks: number, withProp: boolean, level: (typeof LEVELS)[number]) {
    const { chunks, props, ids } = await this.writeFor(this.tenant, doc, nChunks, withProp, level);
    this.present.set(doc, { chunks, props });
    for (const id of ids) this.everIds.get(doc)!.add(id);
  }

  private async writeFor(tenant: string, doc: Doc, nChunks: number, withProp: boolean, level: (typeof LEVELS)[number]) {
    const FACT = factOf(level);
    const chunks = Array.from({ length: nChunks }, (_, i) => ({
      id: randomUUID(),
      content: `${doc} chunk ${i}`,
      chunkIndex: i,
      tokenCount: 5,
      metadata: {},
      embedding: EMBEDDING,
      embeddingModel: "law-model",
      factContext: FACT,
      propositions: withProp ? [{ id: randomUUID(), content: `${doc} prop ${i}`, embedding: EMBEDDING, embeddingModel: "law-model", factContext: FACT }] : [],
    }));
    const write: DocumentWrite = { source: sourceOf(doc), sourceID: sourceIdOf(doc), sourceUrl: null, title: null, content: doc, metadata: { format: "markdown" }, chunks };
    await this.store.writeDocument(tenant, write);
    const props = chunks.flatMap((c) => c.propositions.map((p) => p.id));
    const ids = chunks.map((c) => c.id);
    return { chunks: ids, props, ids: [...ids, ...props] };
  }

  private async derive(docs: Doc[]) {
    const tag = `seed-${this.seeds.length}`;
    const chunkIds = docs.flatMap((d) => this.present.get(d)!.chunks);
    await this.pool.query("INSERT INTO summaries (tenant_id, level, content, chunk_ids, metadata) VALUES ($1, 0, 's', $2::uuid[], $3)", [this.tenant, chunkIds, JSON.stringify({ tag })]);
    const { rows } = await this.pool.query("INSERT INTO entities (tenant_id, type, name) VALUES ($1, 'concept', $2) RETURNING id", [this.tenant, tag]);
    for (const d of docs) {
      await this.pool.query("INSERT INTO entity_documents (tenant_id, entity_id, document_id) VALUES ($1, $2, $3)", [this.tenant, rows[0].id, await this.docRowId(d)]);
      await this.pool.query("INSERT INTO links (tenant_id, from_type, from_id, to_type, to_id, rel) VALUES ($1, 'chunk', $2, 'entity', $3, $4)", [this.tenant, this.present.get(d)!.chunks[0], rows[0].id, tag]);
    }
    this.seeds.push({ tag, docs, deleted: new Set() });
  }

  private async remove(doc: Doc, times: number) {
    for (let i = 0; i < times; i++) {
      try {
        await this.del.execute(this.tenant, sourceOf(doc), sourceIdOf(doc));
      } catch (e) {
        this.errors.push(`delete #${i + 1} of ${doc} threw: ${(e as Error).message}`);
      }
    }
    this.present.delete(doc);
    for (const s of this.seeds) if (s.docs.includes(doc)) s.deleted.add(doc);
  }

  actions() {
    const doc = Gen.choice([...DOCS]);
    return [
      action("write", { doc, n: Gen.int(1, 3), withProp: Gen.bool(), level: Gen.choice([...LEVELS]) }, ({ doc, n, withProp, level }) => this.write(doc, n, withProp, level)),
      action("derive", { a: doc, b: doc, shared: Gen.bool() }, async ({ a, b, shared }) => {
        const docs = shared && a !== b ? [a, b] : [a];
        if (docs.every((d) => this.present.has(d))) await this.derive(docs);
      }),
      action("delete", { doc }, ({ doc }) => this.remove(doc, 1)),
      action("deleteRetried", { doc }, ({ doc }) => this.remove(doc, 2)),
    ];
  }

  private async count(sql: string, params: unknown[]): Promise<number> {
    const { rows } = await this.pool.query(sql, params);
    return Number(rows[0].n);
  }

  async check(c: C) {
    live.runs++;
    c.verify(this.errors.length === 0, this.errors.join("; "));
    const nb = this.bystander.length;
    c.verify((await this.count("SELECT count(*) n FROM documents WHERE tenant_id = $1", [this.other])) === DOCS.length, "another tenant's document was deleted");
    c.verify((await this.count("SELECT count(*) n FROM embeddings WHERE source_id = ANY($1::uuid[])", [this.bystander])) === nb, "another tenant's embedding was deleted");
    c.verify((await this.count("SELECT count(*) n FROM fact_context WHERE subject_id = ANY($1::uuid[])", [this.bystander])) === nb, "another tenant's fact_context was deleted");
    for (const d of DOCS) {
      const cur = this.present.get(d);
      c.verify((await this.docRowId(d) !== undefined) === (cur !== undefined), `document ${d} presence disagrees with the model`);
      const stale = [...this.everIds.get(d)!].filter((id) => !cur || (!cur.chunks.includes(id) && !cur.props.includes(id)));
      if (stale.length) {
        const ids = [stale];
        live.staleChecked += stale.length;
        if (d.startsWith("note-")) live.staleNotes += stale.length;
        c.verify((await this.count("SELECT count(*) n FROM chunks WHERE id = ANY($1::uuid[])", ids)) === 0, `chunks of deleted/replaced ${d} remain`);
        c.verify((await this.count("SELECT count(*) n FROM propositions WHERE id = ANY($1::uuid[])", ids)) === 0, `propositions of deleted/replaced ${d} remain`);
        c.verify((await this.count("SELECT count(*) n FROM embeddings WHERE source_id = ANY($1::uuid[])", ids)) === 0, `embeddings of deleted/replaced ${d} remain`);
        c.verify((await this.count("SELECT count(*) n FROM fact_context WHERE subject_id = ANY($1::uuid[])", ids)) === 0, `fact_context of deleted/replaced ${d} remain`);
      }
      if (cur) {
        live.survivorsChecked++;
        const all = [...cur.chunks, ...cur.props];
        c.verify((await this.count("SELECT count(*) n FROM chunks WHERE id = ANY($1::uuid[])", [cur.chunks])) === cur.chunks.length, `a surviving chunk of ${d} was lost`);
        c.verify((await this.count("SELECT count(*) n FROM embeddings WHERE source_id = ANY($1::uuid[])", [all])) === all.length, `a surviving embedding of ${d} was lost`);
        c.verify((await this.count("SELECT count(*) n FROM fact_context WHERE subject_id = ANY($1::uuid[])", [all])) === all.length, `a surviving fact_context of ${d} was lost`);
      }
    }
    for (const s of this.seeds) {
      const dead = s.docs.every((d) => s.deleted.has(d));
      const n = (sql: string) => this.count(sql, [this.tenant, s.tag]);
      const summaries = await n("SELECT count(*) n FROM summaries WHERE tenant_id = $1 AND metadata->>'tag' = $2");
      const entities = await n("SELECT count(*) n FROM entities WHERE tenant_id = $1 AND name = $2");
      // Aggregates (summaries, entities, links, provenance) may outlive deleted members until the next batch run
      // (spec-indexing.md O2, accepted), so only the converse is asserted: derived rows of a surviving source are untouched.
      if (!dead) {
        c.verify(summaries === 1 && entities === 1, `${s.tag} still has a surviving source document but was removed`);
      }
    }
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new DeletePropagationLaw());
  afterAll(() => {
    // Skipped when a --law filter kept this law from running.
    if (live.runs > 0) {
      expect(live.staleChecked).toBeGreaterThan(0);
      expect(live.staleNotes).toBeGreaterThan(0);
      expect(live.survivorsChecked).toBeGreaterThan(0);
    }
  });
} else {
  it.skip(`delete propagation law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}

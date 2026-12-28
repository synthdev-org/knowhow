// lexlegis law (DATABASE-BACKED): a note-source document is stamped LLM-forbidden and never reaches enrichment, whatever its
// visibility (plan-agent-memory.md Phase 1 entry gate 3; spec-shared-memory.md Phase 0 guard trace). Extends the text-level
// pins (enrichment-guard-pins.test.ts) and the behavioural law over fakes (policy-never-reaches-llm.test.ts) with the REAL
// DocumentIngestService + PgDocumentStore + PgContainerIndexingPolicyStore on the dedicated test database.
// Invariants, after any sequence of note ingests (visibility private|org, create and update) and tenant-default flips (the
// re-stamp path, default true included):
//  N1  every `agent-notes` document row has llm_enrichment = false;
//  N2  the Enricher fake is never called for a note (no prefix-fusion, no proposition, no entity call);
//  N3  no proposition, summary, entity or entity-provenance row exists for the tenant's notes.
// A control document of an ordinary source under the same default-true tenant DOES reach the enricher, so N2 is not vacuous.
// Visibility is carried as metadata until the P1-06 column exists (the stamp must not depend on it either way); re-point it at
// the column then. LIMIT: the test DB user bypasses RLS, so tenant isolation is the adapter's explicit predicates.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { expect, it } from "vitest";

import { DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore } from "../../packages/indexing/src/index.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureManagementSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

// "shared" is the share transition: an org write stamped shared_by/shared_at over an earlier private one.
const VISIBILITIES = ["private", "org", "shared"] as const;

class NoteStampingLaw extends Law {
  tx?: Tx;
  pool!: any;
  tenant!: string;
  ingest!: DocumentIngestService;
  policy!: PgContainerIndexingPolicyStore;
  noteCalls = 0;
  controlCalls = 0;
  inControl = false;

  override async beforeRun() {
    this.tx = await openTx();
    this.pool = this.tx.pool as any;
    await ensureManagementSchemas(this.pool);
    this.tenant = randomUUID();
    await insertTenant(this.pool, this.tenant, "note-stamp");
    const resolver = new PgTenantResolver(this.pool);
    const pools = { default: this.pool };
    const call = async <T>(v: T): Promise<T> => {
      if (this.inControl) this.controlCalls++;
      else this.noteCalls++;
      return v;
    };
    this.policy = new PgContainerIndexingPolicyStore(pools, resolver);
    this.ingest = new DocumentIngestService({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 }, markdown: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } } as never),
      enricher: {
        enrichChunk: () => call({ summary: "s", intent: "i", questions: [] }),
        extractPropositions: () => call([]),
        extractEntities: () => call({ entities: [], relationships: [] }),
        summarizeCluster: () => call(""),
        summarizeCommunity: () => call(""),
      } as never,
      embedder: { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-v1" },
      tenantResolver: resolver,
      documentStore: new PgDocumentStore(pools, resolver),
      graphStore: { upsertEntities: async () => {} } as never,
      containerIndexingPolicyResolver: this.policy,
    });
    this.noteCalls = 0;
    this.controlCalls = 0;
    await this.policy.setTenantDefault(this.tenant, true); // the worst case: the tenant default asks for enrichment
    this.inControl = true;
    await this.put("law", "control", undefined);
    this.inControl = false;
    if (this.controlCalls === 0) throw new Error("control: an ordinary document under default-true never reached the enricher, the law would be vacuous");
  }

  override async afterRun() {
    await this.tx?.rollback();
  }

  given() {}
  override runs() { return 15; }
  override maxActions() { return 10; }

  private put(source: string, sourceID: string, visibility?: string) {
    return this.ingest.indexDocument({
      tenantId: this.tenant, source, sourceID, sourceUrl: null, title: sourceID, content: `note body ${sourceID} alpha`, format: "plaintext",
      assertedAt: "2026-01-01T00:00:00Z", metadata: {}, ...(source === "agent-notes" ? { visibility: visibility === "private" ? "private" as const : "org" as const, ...(visibility === "private" ? { ownerSubject: "owner-a" } : {}), ...(visibility === "shared" ? { ownerSubject: "owner-a", sharedBy: "owner-a", sharedAt: new Date().toISOString() } : {}) } : {}), contextDefaults: { scopes: [], trustTier: 3, sensitivity: "internal" },
    });
  }

  actions() {
    return [
      // `slot` repeats on purpose: the second ingest of a key is the UPDATE path.
      action("ingestNote", { slot: Gen.int(0, 3), vis: Gen.choice(VISIBILITIES) }, async ({ slot, vis }) => {
        await this.put("agent-notes", `u/k${slot}`, vis);
      }),
      action("flipTenantDefault", { on: Gen.bool() }, async ({ on }) => {
        await this.policy.setTenantDefault(this.tenant, on);
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.noteCalls === 0, `the enricher was called ${this.noteCalls} times for note documents`);
    const rows = (await this.pool.query("SELECT llm_enrichment FROM documents WHERE tenant_id = $1 AND source = 'agent-notes'", [this.tenant])).rows;
    c.verify(rows.every((r: { llm_enrichment: boolean }) => r.llm_enrichment === false), "a note document is not stamped llm_enrichment = false");
    for (const t of ["propositions", "summaries", "entity_documents", "entities"]) {
      const n = (await this.pool.query(`SELECT count(*)::int AS n FROM ${t} WHERE tenant_id = $1`, [this.tenant])).rows[0].n;
      c.verify(n === 0, `${t} has ${n} rows for a tenant holding only notes`);
    }
    // A share transition stays an org note: stamped by the owner, never private, still no derived rows (checked above).
    const badShare = (await this.pool.query("SELECT count(*)::int AS n FROM documents WHERE tenant_id = $1 AND source = 'agent-notes' AND shared_at IS NOT NULL AND (visibility <> 'org' OR shared_by IS DISTINCT FROM 'owner-a')", [this.tenant])).rows[0].n;
    c.verify(badShare === 0, `${badShare} shared notes are not org or lack the owner stamp`);
    // resolveEntity/neighbors are classed "D" (derived from org documents only): no provenance row may point at a private document.
    const leaked = (await this.pool.query("SELECT count(*)::int AS n FROM entity_documents ed JOIN documents d ON d.id = ed.document_id WHERE ed.tenant_id = $1 AND d.visibility = 'private'", [this.tenant])).rows[0].n;
    c.verify(leaked === 0, `${leaked} entity_documents rows point at private documents`);
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new NoteStampingLaw());
} else {
  it.skip(`note stamping law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {
    expect(gate.reason).toBeTruthy();
  });
}

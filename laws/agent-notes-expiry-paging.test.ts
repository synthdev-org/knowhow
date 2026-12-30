// lexlegis law, DATABASE-BACKED (plan-agent-memory.md Phase 3, LL3-3 keyset paging, HL3-5 boundary and NULL TTL, LL3-11 pin):
// the REAL PgDocumentStore writes notes of two tenants with expiry instants drawn from a tiny set (so many rows tie), some NULL
// (never expire); the REAL PgDocumentCatalog.listExpired is walked with a random page size, with inserts landing between pages:
//  - every row that existed at the start with expires_at <= now is returned exactly once (no skip, no repeat), including a row
//    whose expires_at EQUALS now (boundary), and none with expires_at > now or NULL, and none of another tenant;
//  - order is (expires_at, id) ascending across pages;
//  - a cursor minted for tenant A used against tenant B never returns A's rows (the cursor carries no tenant: it is a position,
//    isolation is the tenant predicate; so it is NOT rejected, it simply seeks within B);
//  - PIN (open decision P3-D2, read-time hide NOT built): an expired note stays readable to its owner through catalog.find and
//    catalog.exists until the sweep deletes it. If the read-time hide is ever built this action must be inverted deliberately.
// Runs in the lexlegis outer transaction on the dedicated test database only (rule-testing rule 10).
import { randomUUID } from "node:crypto";

import { PgDocumentCatalog, PgDocumentStore, type TenantPoolMap } from "@knowhow/indexing";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { afterAll, expect, it } from "vitest";

import { ensureIndexingVisibilitySchema, openTx, testDatabaseGate } from "./db/db-support.ts";

const SOURCE = "agent-notes";
const BASE = Date.parse("2030-01-01T00:00:00Z");
const INSTANTS = [0, 0, 1, 2, 3].map((d) => new Date(BASE + d * 1000).toISOString()); // ties on purpose
const live = { walks: 0, boundary: 0, crossTenant: 0, pinned: 0, nullTtl: 0, interleaved: 0 };

interface Row { tenant: string; sourceId: string; expiresAt: string | null; visibility: "private" | "org"; owner: string }

class ExpiryPagingLaw extends Law {
  tx?: Tx;
  pool: any;
  store!: PgDocumentStore;
  catalog!: PgDocumentCatalog;
  tenants = [randomUUID(), randomUUID()];
  rows: Row[] = [];
  problems: string[] = [];
  n = 0;

  override async beforeRun() {
    this.tx = await openTx();
    this.pool = this.tx.pool;
    await ensureIndexingVisibilitySchema(this.pool);
    const pools = { default: this.pool } as unknown as TenantPoolMap;
    const resolver = { resolve: async () => ({ ok: true as const, dbTarget: null }) } as any;
    this.store = new PgDocumentStore(pools, resolver);
    this.catalog = new PgDocumentCatalog(pools, resolver);
    this.tenants = [randomUUID(), randomUUID()];
    this.rows = [];
    this.problems = [];
    this.n = 0;
  }
  override async afterRun() { await this.tx?.rollback(); }
  override runs() { return 25; }
  override maxActions() { return 10; }
  given() {}

  private async add(t: number, instant: number, visibility: "private" | "org") {
    const owner = t === 0 ? "u0" : "u1";
    const expiresAt = instant < 0 ? null : INSTANTS[instant]!;
    const sourceId = `${owner}/n${this.n++}`;
    await this.store.writeDocument(this.tenants[t]!, {
      source: SOURCE, sourceID: sourceId, sourceUrl: null, title: sourceId, content: "c", metadata: { format: "markdown" },
      visibility, ownerSubject: `user:${owner}`, ...(expiresAt !== null && { expiresAt }), chunks: [],
    });
    this.rows.push({ tenant: this.tenants[t]!, sourceId, expiresAt, visibility, owner });
  }

  private async walk(t: number, now: string, limit: number, insertBetween: boolean) {
    const tenant = this.tenants[t]!;
    const start = this.rows.filter((r) => r.tenant === tenant && r.expiresAt !== null && r.expiresAt <= now).map((r) => r.sourceId);
    const seen: Array<{ sourceId: string; expiresAt: string }> = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 200; guard++) {
      const page = await this.catalog.listExpired(tenant, SOURCE, { now, limit, ...(cursor !== undefined && { cursor }) });
      seen.push(...page.items.map((i) => ({ sourceId: i.sourceId, expiresAt: i.expiresAt })));
      if (page.nextCursor === undefined) break;
      cursor = page.nextCursor;
      if (insertBetween) { await this.add(t, guard % INSTANTS.length, "org"); live.interleaved++; }
    }
    live.walks++;
    live.nullTtl += this.rows.filter((r) => r.tenant === tenant && r.expiresAt === null).length; // NULL-TTL rows present and (checked below) never returned
    const ids = seen.map((s) => s.sourceId);
    if (new Set(ids).size !== ids.length) this.problems.push(`a row repeated across pages (limit ${limit})`);
    for (const id of start) if (!ids.includes(id)) this.problems.push(`row ${id} existing at the start was skipped (limit ${limit})`);
    const mine = new Set(this.rows.filter((r) => r.tenant === tenant).map((r) => r.sourceId));
    for (const s of seen) {
      const row = this.rows.find((r) => r.tenant === tenant && r.sourceId === s.sourceId);
      if (!mine.has(s.sourceId) || !row) this.problems.push(`another tenant's or unknown row ${s.sourceId} returned`);
      else if (row.expiresAt === null || row.expiresAt > now) this.problems.push(`${s.sourceId} (expires ${String(row.expiresAt)}) returned for now=${now}`);
      if (row?.expiresAt === now) live.boundary++;
    }
    for (let i = 1; i < seen.length; i++) if (seen[i - 1]!.expiresAt > seen[i]!.expiresAt) this.problems.push("expiry order broke across pages");
  }

  actions() {
    return [
      action("add", { t: Gen.int(0, 1), instant: Gen.int(-1, INSTANTS.length - 1), vis: Gen.choice(["private", "org"] as const), n: Gen.int(1, 4) }, async ({ t, instant, vis, n }) => {
        for (let i = 0; i < n; i++) await this.add(t, instant, vis);
      }),
      action("walk", { t: Gen.int(0, 1), now: Gen.int(0, INSTANTS.length - 1), limit: Gen.int(1, 4), between: Gen.bool() }, async ({ t, now, limit, between }) => this.walk(t, INSTANTS[now]!, limit, between)),
      action("cross_tenant_cursor", { limit: Gen.int(1, 2) }, async ({ limit }) => {
        const now = INSTANTS.at(-1)!;
        const page = await this.catalog.listExpired(this.tenants[0]!, SOURCE, { now, limit });
        if (page.nextCursor === undefined) return;
        const other = await this.catalog.listExpired(this.tenants[1]!, SOURCE, { now, limit: 1000, cursor: page.nextCursor }).catch(() => ({ items: [] as Array<{ sourceId: string }> }));
        live.crossTenant++;
        const foreign = new Set(this.rows.filter((r) => r.tenant === this.tenants[0]).map((r) => r.sourceId));
        if (other.items.some((i) => foreign.has(i.sourceId))) this.problems.push("a tenant A cursor surfaced tenant A rows through tenant B");
      }),
      action("pin_expired_still_readable", { }, async () => {
        const r = this.rows.find((x) => x.tenant === this.tenants[0] && x.expiresAt !== null && x.expiresAt < new Date(BASE + 10_000).toISOString());
        if (!r) return;
        live.pinned++;
        const found = await this.catalog.find(r.tenant, SOURCE, r.sourceId, `user:${r.owner}` as never, []).catch(() => null);
        const exists = await this.catalog.exists(r.tenant, SOURCE, r.sourceId, `user:${r.owner}` as never, []).catch(() => false);
        // Viewer shape is whatever the catalog expects; if neither answers the pin is inconclusive, never silently green.
        if (found === null && !exists) this.problems.push(`PIN: expired note ${r.sourceId} is not readable before the sweep (P3-D2 read-time hide appears to be built: update this law)`);
      }),
    ];
  }

  check(c: C) { c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | ")); }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new ExpiryPagingLaw());
  afterAll(() => {
    if (live.walks > 0) for (const k of ["walks", "boundary", "crossTenant", "nullTtl", "interleaved", "pinned"] as const) expect(live[k], `${k} arm never ran`).toBeGreaterThan(0);
  });
} else it.skip(`expiry_paging law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => expect(gate.reason).toBeTruthy());
void randomUUID;

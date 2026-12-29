/* eslint-disable @typescript-eslint/no-non-null-assertion, security/detect-object-injection -- measurement script; repo typecheck is authoritative */
// #lizard forgives global
/**
 * docs/plans/plan-agent-memory.md Phase 5 "Step A": measure duplicate and conflict noise in the top-k of note retrieval and
 * whether ranking alone already removes it, so enabling beliefs (the per-tenant observationsEnabled setting) is a measured, owner-made call.
 * A MEASUREMENT run, NOT a PR gate. Seeds tools/fixtures/agent-notes-noise-set.json through PgDocumentStore (hashed bag-of-words
 * vectors, deterministic) and ranks with PgIndexQuery.searchCandidates (dense + keyword arms, supersession filter; NO reranker
 * and NO rank-time duplicate collapse exists in search/, so this is the ranking path's candidate stage).
 * "Beliefs on" is a SIMULATION over the same ranked list: a deterministic stand-in model that groups exactly the fixture's
 * duplicate clusters and conflict pairs (an upper bound on what a real model achieves). No real-model measurement is made.
 * Scratch DB only (assertSafeTestPostgres). Usage:
 *   doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test pnpm run bench:agent-notes-noise -- [--k 5]
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import { AgeGraphStore, PgDocumentStore, PgIndexQuery, type DocumentWrite } from "@knowhow/indexing";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant } from "@knowhow/tenancy";

import assertSafeTestPostgres from "./assert-safe-test-postgres.js";

const DIMENSIONS = 384;
/** shortcut: seeded-set thresholds, not product limits; revisit when a real note set is measured. */
const JUSTIFY_AT = 0.15;

export interface NoiseSet {
  notes: { id: string; text: string }[];
  duplicateClusters: { id: string; notes: string[] }[];
  conflicts: { notes: [string, string]; newer: string }[];
  questions: { q: string; answer: string[] }[];
}

export function parseArgs(argv: readonly string[]): { k: number } {
  const out = { k: 5 };
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === "--") { i -= 1; continue; }
    const n = Number(argv[i + 1]);
    if (argv[i] !== "--k" || !Number.isInteger(n) || n <= 0) throw new Error(`bad argument ${JSON.stringify(argv[i])} ${JSON.stringify(argv[i + 1])}`);
    out.k = n;
  }
  return out;
}

/** Deterministic hashed bag-of-words unit vector. */
export function hashVector(text: string): number[] {
  const v = new Array<number>(DIMENSIONS).fill(0);
  for (const tok of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) v[createHash("sha256").update(tok).digest().readUInt16BE(0) % DIMENSIONS]! += 1;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

/** Share of top-k slots that repeat a duplicate cluster already present earlier in the list. */
export function duplicateRate(tops: readonly (readonly string[])[], clusterOf: ReadonlyMap<string, string>): number {
  if (tops.length === 0) return 0;
  let sum = 0;
  for (const top of tops) {
    const seen = new Set<string>();
    let redundant = 0;
    for (const id of top) {
      const c = clusterOf.get(id);
      if (c === undefined) continue;
      if (seen.has(c)) redundant += 1; else seen.add(c);
    }
    sum += top.length === 0 ? 0 : redundant / top.length;
  }
  return sum / tops.length;
}

/** Share of questions whose top-k holds both sides of a conflicting pair. */
export function conflictRate(tops: readonly (readonly string[])[], pairs: readonly (readonly [string, string])[]): number {
  if (tops.length === 0) return 0;
  return tops.filter((top) => pairs.some(([a, b]) => top.includes(a) && top.includes(b))).length / tops.length;
}

/** Share of questions with at least one answer in the top-k. */
export function recallAtK(tops: readonly (readonly string[])[], answers: readonly (readonly string[])[], k: number): number {
  if (tops.length === 0) return 0;
  return tops.filter((top, i) => top.slice(0, k).some((id) => answers[i]!.includes(id))).length / tops.length;
}

export interface BeliefGroup { id: string; notes: readonly string[] }

/** The fixture's own groups: what the deterministic stand-in model would write (an upper bound). */
export function fixtureGroups(set: NoiseSet): BeliefGroup[] {
  return [...set.duplicateClusters.map((c) => ({ id: c.id, notes: c.notes })), ...set.conflicts.map((c) => ({ id: c.notes.join("+"), notes: c.notes }))];
}

/** Collapses a ranked note list into belief entries: one `belief:<id>` per group (a note in several groups goes to the first), other notes stay. */
export function applyBeliefs(ranked: readonly string[], set: NoiseSet, groups: readonly BeliefGroup[] = fixtureGroups(set)): string[] {
  const group = new Map<string, string>();
  for (const g of groups) for (const n of g.notes) if (!group.has(n)) group.set(n, `belief:${g.id}`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ranked) {
    const g = group.get(id) ?? id;
    if (!seen.has(g)) { seen.add(g); out.push(g); }
  }
  return out;
}

/** Fixture integrity: unique ids, every reference resolves, each conflict's `newer` is one of its pair. Returns problems. */
export function checkFixture(set: NoiseSet): string[] {
  const ids = new Set(set.notes.map((n) => n.id));
  const bad: string[] = [];
  if (ids.size !== set.notes.length) bad.push("duplicate note id");
  const need = (id: string, where: string): void => { if (!ids.has(id)) bad.push(`${where}: unknown note ${id}`); };
  for (const c of set.duplicateClusters) for (const n of c.notes) need(n, `cluster ${c.id}`);
  for (const c of set.conflicts) { for (const n of c.notes) need(n, "conflict"); if (!c.notes.includes(c.newer)) bad.push(`conflict newer ${c.newer} not in pair`); }
  for (const q of set.questions) { if (q.answer.length === 0) bad.push(`no answer: ${q.q}`); for (const n of q.answer) need(n, `question ${q.q}`); }
  return bad;
}

// #lizard forgives
export function summarize(set: NoiseSet, ranked: readonly (readonly string[])[], k: number, groups: readonly BeliefGroup[] = fixtureGroups(set)) {
  const clusterOf = new Map(set.duplicateClusters.flatMap((c) => c.notes.map((n) => [n, c.id] as const)));
  const pairs = set.conflicts.map((c) => c.notes);
  const off = ranked.map((r) => r.slice(0, k));
  // Beliefs on: collapse, then take the top-k entries; a belief covers every note of its group.
  const on = ranked.map((r) => applyBeliefs(r, set, groups).slice(0, k));
  const covered = new Map(groups.map((g) => [`belief:${g.id}`, g.notes] as const));
  const cover = (entry: string): readonly string[] => covered.get(entry) ?? [entry];
  const answers = set.questions.map((q) => q.answer);
  const dupOff = duplicateRate(off, clusterOf);
  const conOff = conflictRate(off, pairs);
  // Duplicate rate on: a slot is redundant when every fixture cluster it covers is already shown earlier in the list.
  const dupOn = on.length === 0 ? 0 : on.reduce((sum, top) => {
    const seen = new Set<string>();
    let redundant = 0;
    for (const e of top) {
      const cs = cover(e).map((n) => clusterOf.get(n)).filter((c): c is string => c !== undefined);
      if (cs.length > 0 && cs.every((c) => seen.has(c))) redundant += 1;
      cs.forEach((c) => seen.add(c));
    }
    return sum + (top.length === 0 ? 0 : redundant / top.length);
  }, 0) / on.length;
  // Conflict rate on: both sides of a pair still present as separate entries.
  const conOn = on.length === 0 ? 0 : on.filter((top) => pairs.some(([a, b]) => top.some((e) => cover(e).includes(a)) && top.some((e) => cover(e).includes(b)) && !top.some((e) => cover(e).includes(a) && cover(e).includes(b)))).length / on.length;
  return {
    k,
    off: { duplicateRate: dupOff, conflictRate: conOff, recallAtK: recallAtK(off, answers, k) },
    on: { duplicateRate: dupOn, conflictRate: conOn, recallAtK: on.filter((top, i) => top.some((e) => cover(e).some((n) => answers[i]!.includes(n)))).length / on.length },
    rankingAlreadyCollapsesDuplicates: dupOff === 0,
    justifiesBeliefs: dupOff >= JUSTIFY_AT || conOff >= JUSTIFY_AT,
  };
}

/** Seeds the set into a fresh tenant, ranks every question, deletes the seeded rows and returns the summary. Caller owns the pool. */
export async function measureNoise(pool: Pool, set: NoiseSet, k: number, groups?: readonly BeliefGroup[]) {
  const pools = { default: pool };
  const resolver = new PgTenantResolver(pool);
  const store = new PgDocumentStore(pools, resolver);
  const query = new PgIndexQuery(pools, resolver, new AgeGraphStore(pools, resolver));
  const author = randomUUID();
  const sourceId = (id: string): string => `agent-notes:${author}/noise/${id}`;
  const noteOfChunk = new Map<string, string>();
  let tenant: string | undefined;
  const seeded: string[] = [];
  try {
    tenant = (await new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) }).execute({ key: `notes-noise-${randomUUID().slice(0, 8)}`, name: "agent notes noise" })).tenant.id;
    for (const n of set.notes) {
      const chunkId = randomUUID();
      noteOfChunk.set(chunkId, n.id);
      const doc: DocumentWrite = {
        source: "agent-notes", sourceID: sourceId(n.id), sourceUrl: null, title: n.id, content: n.text, metadata: { format: "plaintext" },
        chunks: [{ id: chunkId, content: n.text, chunkIndex: 0, tokenCount: 20, metadata: {}, embedding: hashVector(n.text), embeddingModel: "hashed-bow",
          factContext: { scopes: ["note:_"], scopeSource: "explicit" as const, assertedAt: new Date().toISOString(), trustTier: 3 as const, sensitivity: "internal" as const, epistemicStatus: "stated" as const, components: [] }, propositions: [] }],
      };
      await store.writeDocument(tenant, doc);
      seeded.push(n.id);
    }
    await pool.query("ANALYZE embeddings");
    const ranked: string[][] = [];
    for (const q of set.questions) {
      const hits = await query.searchCandidates({ tenantId: tenant, viewer: null, vector: hashVector(q.q), queryText: q.q, sourceTypes: ["chunk"], accessLevel: "internal", asOf: new Date().toISOString(), includeSuperseded: false, includeExpired: false, limit: 50 });
      ranked.push([...new Set(hits.map((h) => noteOfChunk.get(h.ref.id)).filter((x): x is string => x !== undefined))]);
    }
    return summarize(set, ranked, k, groups);
  } finally {
    if (tenant !== undefined) for (const id of seeded) await store.deleteDocument(tenant, "agent-notes", sourceId(id));
  }
}


async function main(): Promise<number> {
  let args: { k: number };
  try { args = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(`agent-notes-noise-check: ${(e as Error).message}\nusage: pnpm run bench:agent-notes-noise -- [--k 5]`);
    return 1;
  }
  const set = JSON.parse(readFileSync(new URL("./fixtures/agent-notes-noise-set.json", import.meta.url), "utf8")) as NoiseSet;
  const problems = checkFixture(set);
  if (problems.length > 0) { console.error(`agent-notes-noise-check: fixture invalid: ${problems.join("; ")}`); return 1; }
  if (!process.env.POSTGRES_DB || !process.env.POSTGRES_USER) { console.error("agent-notes-noise-check: POSTGRES_DB and POSTGRES_USER are required (scratch database only)"); return 1; }
  assertSafeTestPostgres();

  const pool = new Pool({ host: process.env.POSTGRES_HOST ?? "localhost", port: Number(process.env.POSTGRES_PORT ?? 5432), database: process.env.POSTGRES_DB, user: process.env.POSTGRES_USER, password: process.env.POSTGRES_PASSWORD, connectionTimeoutMillis: 5_000 });
  try {
    console.info(JSON.stringify({ check: "agent-notes-noise", notes: set.notes.length, questions: set.questions.length, realModel: false, ...(await measureNoise(pool, set, args.k)) }, null, 2));
    return 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(); } catch (error) { console.error("agent-notes-noise-check: unexpected failure", error); process.exitCode = 1; }
}

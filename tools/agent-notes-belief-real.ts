/* eslint-disable @typescript-eslint/no-non-null-assertion, security/detect-object-injection -- measurement script; repo typecheck is authoritative */
// #lizard forgives global
/**
 * docs/plans/plan-agent-memory.md Phase 5 "Step B": the REAL-model arm of the noise check. Runs the production `ObserveNotes` job
 * (real `ChatBeliefModel` prompts, real validation and rendering) over the noise fixture with an OpenAI-compatible local model
 * (seppia), in memory (no DB for the job), then feeds the groups the model actually wrote into `measureNoise` (scratch DB for the
 * ranking arm only, `assertSafeTestPostgres`). A MEASUREMENT, not a PR gate; the verdict rule is pre-registered in
 * tools/bench/results/2026-12-29-agent-notes-belief-step-b/README.md. Usage:
 *   doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test LLM_BASE_URL=http://127.0.0.1:8003/v1 LLM_MODEL=seppia \
 *     pnpm run bench:agent-notes-belief-real -- --out <dir> [--runs 3] [--k 5]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import { ObserveNotes, type BeliefStore, type BeliefWrite, type CorpusNote, type ObservationSettings } from "../packages/agent-notes/src/index.js";
import { LmStudioChatModel, type LlmCallContext } from "../packages/llm-provider/src/index.js";
import { parseJsonDefensively } from "../packages/llm-provider/src/chat-model/json-parsing.js";

import { ChatBeliefModel, GuardedBudgetGate, parseBelief } from "../apps/server/src/agent-notes-runtime/compose-observations.js";
import assertSafeTestPostgres from "./assert-safe-test-postgres.js";
import { checkFixture, measureNoise, type BeliefGroup, type NoiseSet } from "./agent-notes-noise-check.js";

const AUTHOR = "00000000-0000-4000-8000-000000000001";
const TENANT = "00000000-0000-4000-8000-0000000000aa";
/** shortcut: a title is the first 8 words of the note text (the fixture has no authored titles); real agents write their own. */
/** Opaque note key: a fixture id such as `retry-a` would hand the model the answer through the ref. */
export const keyOf = (id: string): string => createHash("sha256").update(id).digest("hex").slice(0, 10);
export const titleOf = (text: string): string => text.split(/\s+/).slice(0, 8).join(" ");

export function parseArgs(argv: readonly string[]): { k: number; runs: number; out: string } {
  const out = { k: 5, runs: 3, out: "" };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (flag === "--") { i -= 1; continue; }
    const v = argv[i + 1];
    if (flag === "--out" && v !== undefined && v !== "") { out.out = v; continue; }
    const n = Number(v);
    if ((flag !== "--k" && flag !== "--runs") || !Number.isInteger(n) || n <= 0) throw new Error(`bad argument ${JSON.stringify(flag)} ${JSON.stringify(v)}`);
    out[flag === "--k" ? "k" : "runs"] = n;
  }
  if (out.out === "") throw new Error("--out <dir> is required");
  return out;
}

export interface WrittenBelief { id: string; notes: string[]; body: string }

/** What a note's "unit" is in the fixture: its duplicate cluster, its conflict pair, or itself. */
function unitOf(set: NoiseSet): Map<string, string> {
  const m = new Map<string, string>();
  for (const c of set.duplicateClusters) c.notes.forEach((n) => m.set(n, `dup:${c.id}`));
  for (const c of set.conflicts) c.notes.forEach((n) => m.set(n, `conflict:${c.notes.join("+")}`));
  for (const n of set.notes) if (!m.has(n.id)) m.set(n.id, `single:${n.id}`);
  return m;
}

const numbers = (s: string): string[] => s.match(/\d+/g) ?? [];

/** Mechanical grading of the beliefs a real model wrote, against the fixture's known structure. */
export function gradeBeliefs(set: NoiseSet, beliefs: readonly WrittenBelief[]) {
  const unit = unitOf(set);
  const text = new Map(set.notes.map((n) => [n.id, n.text] as const));
  // A false merge: a belief whose evidence spans more than one fixture unit (it joins unrelated notes).
  const falseMerges = beliefs.filter((b) => new Set(b.notes.map((n) => unit.get(n))).size > 1).map((b) => b.id);
  const coveredBy = (u: string): boolean => beliefs.some((b) => b.notes.length > 0 && b.notes.every((n) => unit.get(n) === u) && new Set(b.notes).size === [...unit].filter(([, x]) => x === u).length);
  const dupMerged = set.duplicateClusters.filter((c) => coveredBy(`dup:${c.id}`)).length;
  const conflicts = set.conflicts.map((c) => {
    const [a, b] = c.notes;
    const older = c.notes.find((n) => n !== c.newer)!;
    const newerOnly = numbers(text.get(c.newer)!).filter((x) => !numbers(text.get(older)!).includes(x));
    const belief = beliefs.find((x) => x.notes.includes(a) && x.notes.includes(b));
    return { pair: c.notes.join("+"), merged: belief !== undefined, statesNewerValue: belief !== undefined && newerOnly.length > 0 && newerOnly.every((x) => numbers(belief.body).includes(x)) };
  });
  return { beliefs: beliefs.length, falseMerges, dupClustersMerged: dupMerged, dupClustersTotal: set.duplicateClusters.length, conflicts };
}

export interface RunMetrics { llmErrors: number; rejected: number; grade: ReturnType<typeof gradeBeliefs>; noise: Awaited<ReturnType<typeof measureNoise>> }

/** Pre-registered rule (README): POSITIVE only if every run passes every criterion; INCONCLUSIVE if only model errors block it; else NEGATIVE. */
export function verdict(runs: readonly RunMetrics[]): { verdict: "POSITIVE" | "NEGATIVE" | "INCONCLUSIVE"; failed: string[] } {
  const failed: string[] = [];
  const errored = runs.some((r) => r.llmErrors > 0 || r.rejected > 0);
  runs.forEach((r, i) => {
    const t = `run${i + 1}`;
    if (r.noise.on.recallAtK < r.noise.off.recallAtK) failed.push(`${t}: recall dropped`);
    if (r.noise.on.duplicateRate > r.noise.off.duplicateRate / 2) failed.push(`${t}: duplicate rate not halved`);
    if (r.noise.on.conflictRate > r.noise.off.conflictRate / 2) failed.push(`${t}: conflict rate not halved`);
    if (r.grade.falseMerges.length > 0) failed.push(`${t}: false merge`);
    if (r.grade.conflicts.some((c) => c.merged && !c.statesNewerValue)) failed.push(`${t}: merged conflict does not state the newer value`);
  });
  if (failed.length === 0 && !errored) return { verdict: "POSITIVE", failed };
  if (failed.length === 0) return { verdict: "INCONCLUSIVE", failed: ["model errors or rejected replies in some run"] };
  return { verdict: "NEGATIVE", failed };
}

class MemoryBeliefs implements BeliefStore {
  readonly docs = new Map<string, BeliefWrite>();
  async list() { return [...this.docs.values()].map((b) => parseBelief(b.sourceId, b.visibility, b.content)); }
  async upsert(_t: string, b: BeliefWrite): Promise<void> { this.docs.set(b.sourceId, b); }
  async delete(_t: string, id: string): Promise<void> { this.docs.delete(id); }
}

async function oneRun(set: NoiseSet, pool: Pool, k: number, raw: LmStudioChatModel, transcript: unknown[]): Promise<RunMetrics> {
  const chat = {
    async generateJSON<T>(prompt: string, context: LlmCallContext, opts?: { maxTokens?: number }): Promise<T> {
      const c = await raw.generateRaw(prompt, opts);
      transcript.push({ callSite: context.callSite, prompt, reply: c.text, usage: c.usage });
      return parseJsonDefensively<T>(c.text);
    },
  };
  const notes: CorpusNote[] = set.notes.map((n, i) => ({ sourceId: `${AUTHOR}/${keyOf(n.id)}`, title: titleOf(n.text), visibility: "org", updatedAt: String(i).padStart(8, "0"), content: n.text }));
  const idOfKey = new Map(set.notes.map((n) => [keyOf(n.id), n.id] as const));
  const beliefs = new MemoryBeliefs();
  const settings: ObservationSettings = { enabled: true, clusterSizeCap: 8, minIntervalMinutes: 0, llmConcurrency: 1, lastRunAt: null, spendLimitMicroUsd: null, period: "daily", perRunTokenCap: null, alertPct: null };
  const model = new ChatBeliefModel({ general: chat, indexing: chat } as never, { llmCall: () => undefined });
  const job = new ObserveNotes({
    corpus: { list: async () => ({ items: notes, hasMore: false }) },
    beliefs, model,
    settings: { resolve: async () => settings },
    gate: new GuardedBudgetGate({ checkBeforeCall: async () => ({ ok: true }) as never }),
    recorder: { recordRun: async () => undefined },
  });
  const outcome = await job.execute({ tenantId: TENANT });
  const written: WrittenBelief[] = [...beliefs.docs.values()].map((b) => {
    const parsed = parseBelief(b.sourceId, b.visibility, b.content);
    return { id: b.sourceId, notes: parsed.evidenceRefs.map((r) => idOfKey.get(r.slice(AUTHOR.length + 1))!), body: b.content.split("\n\n---\n\n").slice(1).join("\n\n---\n\n") };
  });
  const groups: BeliefGroup[] = written.map((b) => ({ id: b.id, notes: b.notes }));
  return { llmErrors: outcome.llmErrors, rejected: outcome.rejected, grade: { ...gradeBeliefs(set, written) }, noise: await measureNoise(pool, set, k, groups), ...{ outcome, written } } as RunMetrics;
}

async function main(): Promise<number> {
  let args: ReturnType<typeof parseArgs>;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`agent-notes-belief-real: ${(e as Error).message}`); return 1; }
  const set = JSON.parse(readFileSync(new URL("./fixtures/agent-notes-noise-set.json", import.meta.url), "utf8")) as NoiseSet;
  const problems = checkFixture(set);
  if (problems.length > 0) { console.error(`fixture invalid: ${problems.join("; ")}`); return 1; }
  if (!process.env.POSTGRES_DB || !process.env.POSTGRES_USER || !process.env.LLM_BASE_URL || !process.env.LLM_MODEL) { console.error("POSTGRES_DB, POSTGRES_USER, LLM_BASE_URL and LLM_MODEL are required"); return 1; }
  assertSafeTestPostgres();
  const raw = new LmStudioChatModel({ baseUrl: process.env.LLM_BASE_URL, model: process.env.LLM_MODEL, timeoutMs: 600_000 });
  const pool = new Pool({ host: process.env.POSTGRES_HOST ?? "localhost", port: Number(process.env.POSTGRES_PORT ?? 5432), database: process.env.POSTGRES_DB, user: process.env.POSTGRES_USER, password: process.env.POSTGRES_PASSWORD, connectionTimeoutMillis: 5_000 });
  mkdirSync(args.out, { recursive: true });
  try {
    const runs: RunMetrics[] = [];
    for (let i = 1; i <= args.runs; i++) {
      const transcript: unknown[] = [];
      const r = await oneRun(set, pool, args.k, raw, transcript);
      runs.push(r);
      writeFileSync(join(args.out, `run${i}-transcript.json`), JSON.stringify(transcript, null, 2));
      writeFileSync(join(args.out, `run${i}-metrics.json`), JSON.stringify(r, null, 2));
    }
    const v = verdict(runs);
    const report = { check: "agent-notes-belief-step-b", date: new Date().toISOString(), model: process.env.LLM_MODEL, baseUrl: process.env.LLM_BASE_URL, k: args.k, notes: set.notes.length, realModel: true, ...v, runs: runs.map((r) => ({ llmErrors: r.llmErrors, rejected: r.rejected, grade: r.grade, off: r.noise.off, on: r.noise.on })) };
    writeFileSync(join(args.out, "report.json"), JSON.stringify(report, null, 2));
    console.info(JSON.stringify(report, null, 2));
    return 0;
  } finally { await pool.end(); }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(); } catch (error) { console.error("agent-notes-belief-real: unexpected failure", error); process.exitCode = 1; }
}

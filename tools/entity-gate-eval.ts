// Phase 6a gate scorer (docs/plans/plan-rag-gaps-2026-12.md, Q8). Pure scoring plus a tiny CLI; NO model call, NO DB.
// Thresholds are PRE-REGISTERED here, before any candidate has been run; change them only before a run, never after.
//   score --labels <labels.json> --runs <runs.json>
//   labels.json: { docs: [{ id, source, sha256, entities: string[], links: string[] }] }   (hand-labelled; sha256 of the document text)
//   runs.json:   { llm: Record<docId, Out>, deterministic: Record<docId, Out> }, Out = { entities, links, llmCalls }
// Exit 0 PASS, 1 usage/integrity, 3 FAIL. A source with no labelled docs is NOT RUN, never a pass.
import { readFileSync } from "node:fs";
import { precisionAtK, recallAtK } from "@knowhow/search";

export const GATE = { minRecallRatio: 0.7, minCallReduction: 0.5, docsPerSource: 20 } as const;

export interface LabelledDoc { id: string; source: string; sha256: string; entities: string[]; links: string[] }
export interface Out { entities: string[]; links: string[]; llmCalls: number }
export interface Runs { llm: Record<string, Out>; deterministic: Record<string, Out> }
export interface SourceResult {
  source: string; docs: number; verdict: "PASS" | "FAIL" | "NOT_RUN";
  llm: { recall: number; precision: number; calls: number }; det: { recall: number; precision: number; calls: number };
  recallRatio: number; callReduction: number; reasons: string[];
}

const mean = (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);

function side(docs: LabelledDoc[], runs: Record<string, Out>) {
  const rs: number[] = []; const ps: number[] = []; let calls = 0;
  for (const d of docs) {
    const o = runs[d.id] as Out | undefined; if (!o) throw new Error(`run has no output for doc ${d.id}`);
    const rel = new Set(d.entities); const got = [...new Set(o.entities)]; const k = Math.max(got.length, 1);
    rs.push(recallAtK(got, rel, Math.max(got.length, rel.size, 1)));
    ps.push(got.length === 0 ? 0 : precisionAtK(got, rel, k));
    calls += o.llmCalls;
  }
  return { recall: mean(rs), precision: mean(ps), calls };
}

export function scoreSource(source: string, docs: LabelledDoc[], runs: Runs): SourceResult {
  const llm = side(docs, runs.llm); const det = side(docs, runs.deterministic);
  const recallRatio = llm.recall === 0 ? 0 : det.recall / llm.recall;
  const callReduction = llm.calls === 0 ? 0 : 1 - det.calls / llm.calls;
  const reasons: string[] = [];
  if (docs.length < GATE.docsPerSource) reasons.push(`sample has ${docs.length} docs, need ${GATE.docsPerSource}`);
  if (recallRatio < GATE.minRecallRatio) reasons.push(`recall ratio ${recallRatio.toFixed(3)} < ${GATE.minRecallRatio}`);
  if (det.precision < llm.precision) reasons.push(`precision ${det.precision.toFixed(3)} < LLM ${llm.precision.toFixed(3)}`);
  if (callReduction < GATE.minCallReduction) reasons.push(`call reduction ${callReduction.toFixed(3)} < ${GATE.minCallReduction}`);
  return { source, docs: docs.length, verdict: reasons.length ? "FAIL" : "PASS", llm, det, recallRatio, callReduction, reasons };
}

export function scoreAll(labels: LabelledDoc[], runs: Runs): SourceResult[] {
  const by = new Map<string, LabelledDoc[]>();
  for (const d of labels) by.set(d.source, [...(by.get(d.source) ?? []), d]);
  return [...by].map(([s, docs]) => scoreSource(s, docs, runs));
}

if (process.argv[1]?.endsWith("entity-gate-eval.ts")) {
  const a = process.argv.slice(2); const arg = (n: string): string | undefined => a[a.indexOf(n) + 1];
  const labelsPath = arg("--labels"); const runsPath = arg("--runs");
  if (a[0] !== "score" || labelsPath === undefined || runsPath === undefined) { console.error("usage: score --labels FILE --runs FILE"); process.exit(1); }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator-supplied CLI paths for a local eval tool, never request input.
  const labels = (JSON.parse(readFileSync(labelsPath, "utf8")) as { docs: LabelledDoc[] }).docs;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator-supplied CLI paths for a local eval tool, never request input.
  const results = scoreAll(labels, JSON.parse(readFileSync(runsPath, "utf8")) as Runs);
  console.log(JSON.stringify({ gate: GATE, results }, null, 2));
  process.exit(results.length === 0 ? 1 : results.every((r) => r.verdict === "PASS") ? 0 : 3);
}

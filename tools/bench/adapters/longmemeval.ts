// LongMemEval (Wu et al., https://github.com/xiaowu0162/LongMemEval), MIT license (GitHub repo and the HF dataset card
// both state it, checked 2026-12-25). Data: https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned, files
// longmemeval_oracle.json (small; evidence sessions only), longmemeval_s_cleaned.json, longmemeval_m_cleaned.json (about
// 2.7 GB). This adapter NEVER downloads: pass a local file with --data.
//
// Mapping: one document per haystack session; relevant = answer_session_ids; so recall is SESSION-level, not the
// paper's turn-level metric, and the corpus pools the sampled questions' sessions (deduped by session id) instead of
// one haystack per question. Do not compare with published numbers. Abstention questions (`_abs`) have no answer
// session and are skipped and counted.
import { existsSync, readFileSync } from "node:fs";

import { sampleItems } from "../core.js";
import type { BenchDataset, DatasetAdapter } from "../types.js";

export const LONGMEMEVAL_URL = "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_oracle.json";

interface Turn { role: string; content: string }
interface Instance {
  question_id: string;
  question_type: string;
  question: string;
  haystack_session_ids: string[];
  haystack_sessions: Turn[][];
  answer_session_ids: string[];
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

function validate(raw: unknown, i: number): Instance {
  const r = raw as Record<string, unknown> | null;
  const bad = (why: string): never => {
    throw new Error(`longmemeval: record ${i} is malformed: ${why}`);
  };
  if (typeof r !== "object" || r === null) return bad("not an object");
  for (const f of ["question_id", "question_type", "question"]) {
    if (typeof r[f] !== "string") bad(`${f} must be a string`);
  }
  if (!isStrings(r.haystack_session_ids) || !isStrings(r.answer_session_ids)) bad("haystack_session_ids and answer_session_ids must be string arrays");
  const sessions = r.haystack_sessions;
  if (!Array.isArray(sessions) || sessions.length !== (r.haystack_session_ids as string[]).length) bad("haystack_sessions must match haystack_session_ids in length");
  for (const s of sessions as unknown[]) {
    if (!Array.isArray(s) || s.some((t) => typeof t?.role !== "string" || typeof t?.content !== "string")) bad("a session must be a list of {role, content} turns");
  }
  return r as unknown as Instance;
}

export function parseLongMemEval(json: string, limitQueries: number, seed: number): BenchDataset {
  const data: unknown = JSON.parse(json);
  if (!Array.isArray(data)) throw new Error("longmemeval: expected a JSON array of instances");
  const instances = data.map(validate);
  const answerable = instances.filter((x) => !x.question_id.endsWith("_abs") && x.answer_session_ids.length > 0);
  const chosen = sampleItems(answerable, Math.min(limitQueries, answerable.length), seed);
  const docs = new Map<string, { id: string; title: string; content: string }>();
  for (const x of chosen) {
    x.haystack_session_ids.forEach((id, j) => {
      if (!docs.has(id)) {
        docs.set(id, { id, title: id, content: x.haystack_sessions[j]!.map((t) => `${t.role}: ${t.content}`).join("\n") });
      }
    });
    const missing = x.answer_session_ids.filter((a) => !x.haystack_session_ids.includes(a));
    if (missing.length > 0) throw new Error(`longmemeval: ${x.question_id} names answer sessions absent from its haystack: ${missing.join(", ")}`);
  }
  return {
    name: "longmemeval",
    license: "MIT",
    source: "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned",
    documents: [...docs.values()],
    queries: chosen.map((x) => ({ id: x.question_id, query: x.question, relevant: x.answer_session_ids, category: x.question_type })),
    skipped: { abstentionQuestions: instances.length - answerable.length },
  };
}

export const longMemEvalAdapter: DatasetAdapter = {
  name: "longmemeval",
  load: ({ dataPath, limitQueries, seed }) => {
    if (dataPath === undefined || !existsSync(dataPath)) {
      throw new Error(
        `longmemeval: pass --data <local json>${dataPath === undefined ? "" : ` (not found: ${dataPath})`}. Nothing is downloaded automatically. ` +
          `Oracle file (smallest): ${LONGMEMEVAL_URL} (MIT license; the S and M files are far larger, M is about 2.7 GB).`,
      );
    }
    return parseLongMemEval(readFileSync(dataPath, "utf-8"), limitQueries, seed);
  },
};

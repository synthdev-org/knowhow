import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { goldenSetAdapter, goldenSetDataset } from "./golden-set.js";
import { longMemEvalAdapter, parseLongMemEval } from "./longmemeval.js";

// SYNTHETIC parser fixture in LongMemEval's documented schema; invented records, not data from the benchmark.
const turn = (role: string, content: string) => ({ role, content });
const records = [
  { question_id: "q1", question_type: "single-session-user", question: "What is my dog's name?", answer: "x", question_date: "d",
    haystack_session_ids: ["s1", "s2"], haystack_dates: ["d", "d"], haystack_sessions: [[turn("user", "hi")], [turn("user", "my dog is Rex"), turn("assistant", "nice")]], answer_session_ids: ["s2"] },
  { question_id: "q2", question_type: "temporal-reasoning", question: "When did I move?", answer: "x", question_date: "d",
    haystack_session_ids: ["s2", "s3"], haystack_dates: ["d", "d"], haystack_sessions: [[turn("user", "my dog is Rex"), turn("assistant", "nice")], [turn("user", "moved in May")]], answer_session_ids: ["s3"] },
  { question_id: "q3_abs", question_type: "single-session-user", question: "What is my cat's name?", answer: "x", question_date: "d",
    haystack_session_ids: ["s1"], haystack_dates: ["d"], haystack_sessions: [[turn("user", "hi")]], answer_session_ids: [] },
];

describe("parseLongMemEval", () => {
  it("maps sessions to deduped documents and answer_session_ids to relevant", () => {
    const d = parseLongMemEval(JSON.stringify(records), 10, 1);
    expect(d.documents.map((x) => x.id).sort()).toEqual(["s1", "s2", "s3"]);
    expect(d.documents.find((x) => x.id === "s2")!.content).toBe("user: my dog is Rex\nassistant: nice");
    expect(d.queries.map((q) => [q.id, q.relevant])).toEqual([["q1", ["s2"]], ["q2", ["s3"]]]);
  });
  it("skips and counts abstention questions", () => {
    expect(parseLongMemEval(JSON.stringify(records), 10, 1).skipped).toEqual({ abstentionQuestions: 1 });
  });
  it("subsamples with a seed", () => {
    const d = parseLongMemEval(JSON.stringify(records), 1, 1);
    expect(d.queries).toHaveLength(1);
    expect(parseLongMemEval(JSON.stringify(records), 1, 1)).toEqual(d);
  });
  it("names the record in a malformed-schema error", () => {
    expect(() => parseLongMemEval(JSON.stringify([{ ...records[0], haystack_sessions: [] }]), 1, 1)).toThrow(/record 0 is malformed/);
  });
  it("rejects an answer session missing from the haystack", () => {
    expect(() => parseLongMemEval(JSON.stringify([{ ...records[0], answer_session_ids: ["zz"] }]), 1, 1)).toThrow(/absent from its haystack/);
  });
});

describe("longMemEvalAdapter.load", () => {
  it("gives a download hint, not a crash, when the file is missing", () => {
    expect(() => longMemEvalAdapter.load({ seed: 1, limitQueries: 1, dataPath: "/nonexistent/x.json" })).toThrow(/huggingface\.co.*MIT/s);
    expect(() => longMemEvalAdapter.load({ seed: 1, limitQueries: 1 })).toThrow(/--data/);
  });
  it("reads a local file", async () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), "lme-")), "d.json");
    writeFileSync(f, JSON.stringify(records));
    expect((await longMemEvalAdapter.load({ seed: 1, limitQueries: 1, dataPath: f })).queries).toHaveLength(1);
  });
});

describe("goldenSetAdapter", () => {
  it("drops unanswerable queries, reports them, and strips pre-existing markers", () => {
    const d = goldenSetDataset(
      { documents: [{ sourceID: "a", title: "A", content: "text [[DOC:a]]" }] },
      { queries: [{ id: "1", query: "q", relevant: ["a"] }, { id: "2", query: "u", relevant: [] }] },
      10,
      1,
    );
    expect(d.documents[0]!.content).toBe("text");
    expect(d.queries.map((q) => q.id)).toEqual(["1"]);
    expect(d.skipped).toEqual({ unanswerableQueries: 1 });
  });
  it("loads the checked-in fixtures with every relevant id in the corpus", async () => {
    const d = await goldenSetAdapter.load({ seed: 1, limitQueries: 1000 });
    const ids = new Set(d.documents.map((x) => x.id));
    expect(d.queries.length).toBeGreaterThan(0);
    expect(d.queries.every((q) => q.relevant.every((r) => ids.has(r)))).toBe(true);
  });
});

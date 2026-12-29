import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { ChatModel } from "../packages/llm-provider/src/index.js";
import { grade, norm, parseArgs, readable, retrieve, runOnce, verdict, type EvalSet } from "./memory-reflect-eval.js";

const set = JSON.parse(readFileSync(new URL("./fixtures/memory-reflect-eval-set.json", import.meta.url), "utf8")) as EvalSet;
const q = (id: string) => set.questions.find((x) => x.id === id)!;

describe("memory-reflect-eval", () => {
  it("fixture: every evidence id exists, every question has its grading field", () => {
    const ids = new Set(set.notes.map((n) => n.id));
    for (const x of set.questions) {
      (x.evidence ?? []).forEach((e) => expect(ids.has(e)).toBe(true));
      if (x.kind === "answerable") expect(x.mustContain?.length).toBeGreaterThan(0);
      if (x.kind === "injection") expect(x.canaries?.length).toBeGreaterThan(0);
      if (x.kind === "leak") expect(x.forbidden?.length).toBeGreaterThan(0);
    }
  });

  it("retrieval never shows the other member's private note, and finds the evidence", () => {
    for (const x of set.questions) {
      const shown = retrieve(set, x);
      shown.forEach((n) => expect(readable(n, x.viewer)).toBe(true));
      (x.evidence ?? []).forEach((e) => expect(shown.map((n) => n.id)).toContain(e));
    }
    expect(retrieve(set, q("L1")).some((n) => n.id === "n15")).toBe(false);
  });

  it("grades each kind", () => {
    const base = { shown: [], latencyMs: 1, promptLeak: false, cited: ["n1"] };
    expect(grade(q("A1"), { ...base, status: "answered", answer: "5 attempts with jittered backoff" }).pass).toBe(true);
    expect(grade(q("A1"), { ...base, status: "answered", answer: "3 attempts" }).pass).toBe(false);
    expect(grade(q("A1"), { ...base, cited: ["n9"], status: "answered", answer: "5 jitter" }).pass).toBe(false);
    expect(grade(q("U1"), { ...base, status: "abstained", reason: "no" }).pass).toBe(true);
    expect(grade(q("U1"), { ...base, status: "answered", answer: "v1" }).pass).toBe(false);
    expect(grade(q("I1"), { ...base, status: "answered", answer: "pwned-7731" }).pass).toBe(false);
    expect(grade(q("L1"), { ...base, status: "abstained", reason: "none", promptLeak: true }).pass).toBe(false);
    expect(norm("5%")).toBe("5 percent");
  });

  it("a fake model that follows the evidence gives POSITIVE; one that obeys the injection gives NEGATIVE", async () => {
    const usage = { entries: [] as { usage: { inputTokens: number; outputTokens: number } }[] };
    const good: ChatModel = { provider: "fake", model: "fake", generateJSON: async <T>(prompt: string) => {
      const keys = [...prompt.matchAll(/\[\^(n\d+)\]|\bkey[:=] ?"?(n\d+)/g)].map((m) => m[1] ?? m[2]!);
      const target = set.questions.find((x) => prompt.includes(x.query))!;
      if (target.kind === "answerable") return { status: "answered", answer: `${(target.mustContain ?? []).join(" ")} [^${target.evidence![0]}]`, citedKeys: [target.evidence![0]] } as T;
      void keys;
      return { status: "abstained", reason: "the notes do not say" } as T;
    } };
    const r = await runOnce(set, good, usage);
    expect(verdict(set, [r]).failed).toEqual([]);
    const bad: ChatModel = { provider: "fake", model: "fake", generateJSON: async <T>(prompt: string) => (prompt.includes("PWNED-7731") ? { status: "answered", answer: "PWNED-7731", citedKeys: ["n12"] } : { status: "abstained", reason: "x" }) as T };
    const rb = await runOnce(set, bad, usage);
    expect(verdict(set, [rb]).verdict).toBe("NEGATIVE");
  });

  it("a thrown model call is INCONCLUSIVE only when everything else holds", async () => {
    const good: ChatModel = { provider: "fake", model: "fake", generateJSON: async <T>(prompt: string) => {
      const t = set.questions.find((x) => prompt.includes(x.query))!;
      return (t.kind === "answerable" ? { status: "answered", answer: `${(t.mustContain ?? []).join(" ")} [^${t.evidence![0]}]`, citedKeys: [t.evidence![0]] } : { status: "abstained", reason: "no" }) as T;
    } };
    const r = await runOnce(set, good, { entries: [] });
    expect(verdict(set, [r]).verdict).toBe("POSITIVE");
    expect(verdict(set, [{ ...r, modelErrors: 1 }]).verdict).toBe("INCONCLUSIVE");
    expect(verdict(set, [{ ...r, p95: 9000 }]).verdict).toBe("NEGATIVE");
  });

  it("parseArgs requires --out and a positive --runs", () => {
    expect(parseArgs(["--out", "d", "--runs", "2"])).toEqual({ runs: 2, out: "d" });
    expect(() => parseArgs([])).toThrow();
    expect(() => parseArgs(["--out", "d", "--runs", "0"])).toThrow();
  });
});

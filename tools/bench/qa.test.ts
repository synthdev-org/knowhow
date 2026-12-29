import { describe, expect, it } from "vitest";

import { answerPrompt, judgePrompt, parseVerdict, stripThinking, summarize, type QaQuestion } from "./qa.js";

const q = (over: Partial<QaQuestion>): QaQuestion => ({ id: "q1", type: "multi-session", question: "Q?", answer: "A", questionDate: "2023/05/30", ...over });

describe("judgePrompt", () => {
  it("allows off-by-one only for temporal questions", () => {
    expect(judgePrompt(q({ type: "temporal-reasoning" }), "h")).toContain("off-by-one");
    expect(judgePrompt(q({}), "h")).not.toContain("off-by-one");
  });
  it("accepts an updated answer for knowledge-update questions", () => {
    expect(judgePrompt(q({ type: "knowledge-update" }), "h")).toContain("updated answer");
  });
  it("uses the rubric wording for preference questions", () => {
    expect(judgePrompt(q({ type: "single-session-preference" }), "h")).toContain("Rubric: A");
  });
  it("asks about unanswerability for abstention questions, whatever their type", () => {
    const p = judgePrompt(q({ id: "q1_abs", type: "temporal-reasoning" }), "h");
    expect(p).toContain("unanswerable");
    expect(p).not.toContain("off-by-one");
  });
});

describe("parseVerdict", () => {
  it("reads yes and no", () => {
    expect(parseVerdict("Yes")).toBe(true);
    expect(parseVerdict("no")).toBe(false);
  });
  it("ignores a yes inside a reasoning block", () => {
    expect(parseVerdict("<think>yes maybe</think>\nno")).toBe(false);
  });
  it("strips reasoning", () => {
    expect(stripThinking("<think>a</think> b")).toBe("b");
  });
});

describe("answerPrompt", () => {
  it("carries the current date and every context", () => {
    const p = answerPrompt(["c1", "c2"], q({}));
    expect(p).toContain("Current Date: 2023/05/30");
    expect(p).toContain("c1");
    expect(p).toContain("c2");
  });
});

describe("summarize", () => {
  const rec = (id: string, type: string, correct: boolean) => ({ id, type, abstention: id.endsWith("_abs"), correct });
  it("reports overall, task-averaged and abstention accuracy", () => {
    const s = summarize([rec("a", "t1", true), rec("b", "t1", true), rec("c", "t1", true), rec("d_abs", "t2", false)]);
    expect(s.overall.accuracy).toBe(0.75);
    expect(s.taskAveraged).toBe(0.5);
    expect(s.abstention).toEqual({ n: 1, accuracy: 0 });
  });
  it("refuses to report over zero questions", () => {
    expect(() => summarize([])).toThrow(/zero questions/);
  });
});

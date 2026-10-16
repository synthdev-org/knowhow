import type { CandidateHit } from "@knowhow/indexing";
import { describe, expect, it } from "vitest";

import { fuseCandidateArms } from "./candidate-fusion.js";

const hit = (id: string, baseScore: number): CandidateHit =>
  ({ ref: { type: "chunk", id }, content: id, baseScore, factContext: null, summary: null, matchedExcerpt: null, conflictFlag: null }) as CandidateHit;
const ids = (hits: CandidateHit[]) => hits.map((h) => h.ref.id);

describe("fuseCandidateArms", () => {
  it("keeps the highest baseScore for a ref present in several arms and attributes the win", () => {
    const r = fuseCandidateArms([[hit("a", 0.5)], [hit("a", 0.9)]], 10);
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]!.baseScore).toBe(0.9);
    expect(r.armWins).toEqual([0, 1]);
    expect(r.winningArms).toEqual([1]);
  });

  it("a single arm is returned unchanged in score order", () => {
    const r = fuseCandidateArms([[hit("b", 0.4), hit("a", 0.8)]], 10);
    expect(ids(r.candidates)).toEqual(["a", "b"]);
  });

  it("an empty arm contributes nothing", () => {
    const r = fuseCandidateArms([[], [hit("a", 0.3)]], 10);
    expect(ids(r.candidates)).toEqual(["a"]);
    expect(r.armWins).toEqual([0, 1]);
  });

  it("truncates the union to exactly overfetchLimit by score desc then ref asc", () => {
    const r = fuseCandidateArms([[hit("d", 0.5), hit("c", 0.5)], [hit("b", 0.5), hit("a", 0.9)]], 3);
    expect(ids(r.candidates)).toEqual(["a", "b", "c"]);
    expect(r.candidates).toHaveLength(3);
  });

  it("is identical under arm permutation (ids and scores)", () => {
    const arms = [[hit("x", 0.7), hit("y", 0.6)], [hit("y", 0.65), hit("z", 0.7)], [hit("w", 0.1)]];
    const fwd = fuseCandidateArms(arms, 3).candidates.map((h) => [h.ref.id, h.baseScore]);
    const rev = fuseCandidateArms([...arms].reverse(), 3).candidates.map((h) => [h.ref.id, h.baseScore]);
    expect(rev).toEqual(fwd);
  });

  it("never exceeds the cap at overfetchLimit 500 with 4 arms, and win counts sum to the pool", () => {
    const arm = (offset: number) => Array.from({ length: 500 }, (_, i) => hit(`r${offset + i}`, 1 - (offset + i) / 5000));
    const r = fuseCandidateArms([arm(0), arm(250), arm(500), arm(750)], 500);
    expect(r.candidates).toHaveLength(500);
    expect(r.armWins.reduce((a, b) => a + b, 0)).toBe(500);
  });
});

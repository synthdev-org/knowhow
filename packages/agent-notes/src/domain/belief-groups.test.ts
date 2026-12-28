import { describe, expect, it } from "vitest";
import { ownerOfSourceId, partitionGroups, type BeliefNote } from "./belief-groups.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const n = (owner: string, key: string, visibility: "org" | "private"): BeliefNote => ({ sourceId: `${owner}/${key}`, visibility, updatedAt: "2026-01-01T00:00:00Z" });

describe("partitionGroups", () => {
  const notes = [n(A, "a1", "org"), n(A, "a2", "private"), n(B, "b1", "private"), n(B, "b2", "private"), n(B, "b3", "org")];
  const groups = partitionGroups(notes);
  it("builds one org group of org notes only", () => {
    const org = groups.filter((g) => g.visibility === "org");
    expect(org).toHaveLength(1);
    expect(org[0]!.notes.map((x) => x.sourceId)).toEqual([`${A}/a1`, `${B}/b3`]);
  });
  it("never mixes owners' private notes", () => {
    for (const g of groups.filter((x) => x.visibility === "private")) {
      for (const note of g.notes.filter((x) => x.visibility === "private")) expect(ownerOfSourceId(note.sourceId)).toBe(g.ownerUuid);
    }
    expect(groups.filter((g) => g.visibility === "private").map((g) => g.ownerUuid)).toEqual([A, B]);
  });
  it("gives an owner's group their private notes plus the org notes", () => {
    const b = groups.find((g) => g.ownerUuid === B)!;
    expect(b.notes.map((x) => x.sourceId)).toEqual([`${A}/a1`, `${B}/b1`, `${B}/b2`, `${B}/b3`]);
  });
  it("is order independent and drops malformed source ids", () => {
    expect(partitionGroups([...notes].reverse())).toEqual(groups);
    expect(partitionGroups([{ sourceId: "org/zzz", visibility: "private", updatedAt: "x" }, { sourceId: "nouuid/k", visibility: "org", updatedAt: "x" }])).toEqual([]);
  });
  it("makes no org group without org notes", () => {
    expect(partitionGroups([n(A, "p", "private")]).map((g) => g.visibility)).toEqual(["private"]);
  });
  it("property: every private note in a group belongs to its owner, over random sets", () => {
    let seed = 7;
    const rnd = (): number => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let r = 0; r < 50; r++) {
      const set = Array.from({ length: 12 }, (_, i) => n([A, B][Math.floor(rnd() * 2)]!, `k${i}`, rnd() < 0.5 ? "org" : "private"));
      for (const g of partitionGroups(set)) {
        if (g.visibility === "org") expect(g.notes.every((x) => x.visibility === "org")).toBe(true);
        else expect(g.notes.filter((x) => x.visibility === "private").every((x) => ownerOfSourceId(x.sourceId) === g.ownerUuid)).toBe(true);
      }
    }
  });
});

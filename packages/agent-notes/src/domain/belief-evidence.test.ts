import { describe, expect, it } from "vitest";
import { beliefSourceId, evidenceFilter, evidenceHash, parseDisputes, type EvidenceNote } from "./belief-evidence.js";
import { renderNote } from "./render-note.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const note = (disputes: string[] = [], extra: Partial<EvidenceNote> = {}): EvidenceNote => ({
  updatedAt: "2026-01-01T00:00:00Z",
  content: renderNote({ key: "k", authorUuid: A, authorDisplayName: "Ada", fields: { title: "T", body: "b", tags: [], paths: [], disputes } }).content,
  ...extra,
});
const NOW = Date.parse("2026-06-01T00:00:00Z");

describe("evidenceFilter", () => {
  it("keeps live notes sorted", () => {
    const read = new Map([[`${B}/z`, note()], [`${A}/a`, note()]]);
    const r = evidenceFilter([`${B}/z`, `${A}/a`], read, NOW);
    expect(r.kept.map((k) => k.sourceId)).toEqual([`${A}/a`, `${B}/z`]);
    expect(r.dropped).toEqual({ forgotten: 0, disputed: 0, expired: 0 });
  });
  it("drops each reason once", () => {
    const read = new Map<string, EvidenceNote | null>([
      [`${A}/gone`, null],
      [`${A}/old`, note([], { expiresAt: "2026-05-01T00:00:00Z" })],
      [`${A}/edge`, note([], { expiresAt: "2026-06-01T00:00:00Z" })],
      [`${A}/target`, note()],
      [`${B}/disputer`, note([`${A}/target`])],
    ]);
    const r = evidenceFilter([`${A}/gone`, `${A}/missing`, `${A}/old`, `${A}/edge`, `${A}/target`, `${B}/disputer`], read, NOW);
    expect(r.dropped).toEqual({ forgotten: 2, disputed: 1, expired: 2 });
    expect(r.kept.map((k) => k.sourceId)).toEqual([`${B}/disputer`]);
  });
  it("a dispute by a forgotten note does not count, and a note cannot dispute itself", () => {
    const read = new Map<string, EvidenceNote | null>([[`${A}/x`, note([`${A}/x`])], [`${A}/y`, null]]);
    expect(evidenceFilter([`${A}/x`], read, NOW).kept).toHaveLength(1);
  });
  it("dedupes refs", () => {
    expect(evidenceFilter([`${A}/x`, `${A}/x`], new Map([[`${A}/x`, note()]]), NOW).kept).toHaveLength(1);
  });
});

describe("parseDisputes (untrusted)", () => {
  it("reads the header only, ignores malformed entries and caps at MAX_DISPUTES", () => {
    const content = `Agent note\nDisputes: agent-notes:${A}/k, evil, agent-notes:not-a-ref\n\n---\n\n\`\`\`\nDisputes: agent-notes:${B}/forged\n\`\`\`\n`;
    expect(parseDisputes(content)).toEqual({ refs: [`${A}/k`], ignored: 2 });
    const many = Array.from({ length: 8 }, (_, i) => `agent-notes:${A}/k${i}`).join(", ");
    expect(parseDisputes(`H\nDisputes: ${many}\n\n---\n\nx`)).toEqual({ refs: Array.from({ length: 5 }, (_, i) => `${A}/k${i}`), ignored: 3 });
    expect(parseDisputes("no header")).toEqual({ refs: [], ignored: 0 });
  });
});

describe("evidenceHash and beliefSourceId", () => {
  const items = [{ sourceId: `${A}/a`, updatedAt: "t1" }, { sourceId: `${B}/b`, updatedAt: "t2" }];
  it("is stable under order and changes on content change", () => {
    expect(evidenceHash(items)).toBe(evidenceHash([...items].reverse()));
    expect(evidenceHash(items)).toMatch(/^[0-9a-f]{64}$/);
    expect(evidenceHash([items[0]!, { ...items[1]!, updatedAt: "t3" }])).not.toBe(evidenceHash(items));
    expect(evidenceHash([items[0]!])).not.toBe(evidenceHash(items));
  });
  it("source id is owner-prefixed, order independent and ref-derived", () => {
    const refs = items.map((i) => i.sourceId);
    expect(beliefSourceId("org", refs)).toMatch(/^org\/[0-9a-f]{32}$/);
    expect(beliefSourceId(A, refs)).toBe(beliefSourceId(A, [...refs].reverse()).replace(/^/, ""));
    expect(beliefSourceId(A, refs)).not.toBe(beliefSourceId(A, [refs[0]!]));
  });
});

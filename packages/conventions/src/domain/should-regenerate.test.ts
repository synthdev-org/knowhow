import { describe, expect, it } from "vitest";

import { FAILED_RETRY_BACKOFF_MS, MIN_REGENERATE_INTERVAL_MS } from "./caps.js";
import { shouldRegenerate, type RegenerateInput } from "./should-regenerate.js";

const NOW = new Date("2026-12-18T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const H = 3_600_000;

/** 100 source files f0..f99 plus a manifest, all hash "h". */
const files = (): Record<string, string> => ({ "package.json": "m", ...Object.fromEntries(Array.from({ length: 99 }, (_, i) => [`src/f${i}.ts`, "h"])) });
const edit = (n: number, base = files()): Record<string, string> => {
  const out = { ...base };
  for (let i = 0; i < n; i++) out[`src/f${i}.ts`] = "changed";
  return out;
};
const prior = (over: Partial<NonNullable<RegenerateInput["prior"]>> = {}): NonNullable<RegenerateInput["prior"]> => ({
  status: "published", sourceHashes: files(), sensitivity: "internal", generatedAt: ago(30 * H), startedAt: ago(30 * H), outcome: "published", ...over,
});
const decide = (over: Partial<RegenerateInput>) => shouldRegenerate({ now: NOW, current: files(), sensitivity: "internal", prior: prior(), ...over });

describe("shouldRegenerate", () => {
  it("never regenerates an unchanged container", () => {
    expect(decide({})).toEqual({ regenerate: false, reason: "unchanged" });
  });

  it.each([
    [4, false],
    [5, true],
    [6, true],
  ])("a %i%% content change regenerates=%s (100 files, threshold 5%)", (n, expected) => {
    const d = decide({ current: edit(n) });
    expect(d.regenerate).toBe(expected);
    if (expected) expect(d).toMatchObject({ reason: "content_changed" });
    else expect(d).toMatchObject({ reason: "below_threshold" });
  });

  it("counts added and removed files as changes", () => {
    const added = { ...files(), ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`new${i}.ts`, "x"])) };
    expect(decide({ current: added }).regenerate).toBe(true);
    const removed = files();
    for (let i = 0; i < 6; i++) delete removed[`src/f${i}.ts`];
    expect(decide({ current: removed }).regenerate).toBe(true);
  });

  it("a manifest change regenerates even below the content threshold", () => {
    expect(decide({ current: { ...files(), "package.json": "m2" } })).toMatchObject({ regenerate: true, reason: "manifest_changed" });
  });

  it("is rate limited to once per 24 h for content and manifest drift (23h59 no, 24h yes)", () => {
    const current = edit(10);
    expect(decide({ current, prior: prior({ generatedAt: ago(MIN_REGENERATE_INTERVAL_MS - 60_000), startedAt: ago(MIN_REGENERATE_INTERVAL_MS - 60_000) }) })).toEqual({ regenerate: false, reason: "min_interval" });
    expect(decide({ current, prior: prior({ generatedAt: ago(MIN_REGENERATE_INTERVAL_MS) }) }).regenerate).toBe(true);
    expect(decide({ current: { ...files(), "package.json": "m2" }, prior: prior({ generatedAt: ago(H) }) })).toEqual({ regenerate: false, reason: "min_interval" });
  });

  it("a sensitivity change forces a regeneration even inside the 24 h window", () => {
    expect(decide({ sensitivity: "confidential", prior: prior({ generatedAt: ago(H), startedAt: ago(H) }) })).toMatchObject({ regenerate: true, reason: "sensitivity_changed" });
  });

  it("regenerates a container with no live profile (never run, purged, unpublished, no recorded sources)", () => {
    expect(decide({ prior: null })).toMatchObject({ regenerate: true, reason: "no_profile" });
    expect(decide({ prior: prior({ status: "purged" }) })).toMatchObject({ regenerate: true, reason: "no_profile" });
    expect(decide({ prior: prior({ status: "unpublished" }) })).toMatchObject({ regenerate: true, reason: "no_profile" });
    expect(decide({ prior: prior({ sourceHashes: null }) })).toMatchObject({ regenerate: true, reason: "no_profile" });
  });

  it("backs off an hour after a failed or timed-out attempt, for every non-manual reason", () => {
    for (const outcome of ["failed", "timed_out"]) {
      const recent = prior({ outcome, startedAt: ago(FAILED_RETRY_BACKOFF_MS - 60_000) });
      expect(decide({ prior: recent, current: edit(10) })).toEqual({ regenerate: false, reason: "backoff" });
      expect(decide({ prior: { ...recent, status: "unpublished" } })).toEqual({ regenerate: false, reason: "backoff" });
      expect(decide({ prior: { ...recent, startedAt: ago(FAILED_RETRY_BACKOFF_MS) }, current: edit(10) }).regenerate).toBe(true);
    }
  });

  it("manual bypasses the thresholds, the 24 h window and the backoff", () => {
    expect(decide({ manual: true })).toEqual({ regenerate: true, reason: "manual" });
    expect(decide({ manual: true, prior: prior({ outcome: "failed", startedAt: ago(1000), generatedAt: ago(1000) }) })).toMatchObject({ regenerate: true, reason: "manual" });
  });

  it("two empty file lists are unchanged, not a division by zero", () => {
    expect(decide({ current: {}, prior: prior({ sourceHashes: {} }) })).toEqual({ regenerate: false, reason: "unchanged" });
  });
});

describe("shouldRegenerate: rule-source trigger (plan A4)", () => {
  const edited = (): Record<string, string> => ({ ...files(), "docs/adr/0001-x.md": "new-hash" });
  const base = { ...files(), "docs/adr/0001-x.md": "old-hash" };
  const run = (rulesEnabled?: boolean) => decide({ current: edited(), prior: prior({ sourceHashes: base }), ...(rulesEnabled === undefined ? {} : { rulesEnabled }) });
  it("an edited ADR is below threshold with the flag off or absent", () => {
    expect(run()).toMatchObject({ regenerate: false, reason: "below_threshold" });
    expect(run(false)).toMatchObject({ regenerate: false, reason: "below_threshold" });
  });
  it("with the flag on it counts like a manifest change", () => expect(run(true)).toEqual({ regenerate: true, reason: "manifest_changed" }));
  it("an edited non-rule file still does not", () =>
    expect(decide({ current: { ...files(), "src/f0.ts": "x" }, rulesEnabled: true })).toMatchObject({ regenerate: false, reason: "below_threshold" }));
});

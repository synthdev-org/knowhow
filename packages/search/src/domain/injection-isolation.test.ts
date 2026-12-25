// INV-I1 (plan-rag-gaps-2026-12.md Phase 5): the injection verdict is never an input to ranking, filtering, dedup or the cursor. The behavioural pin is
// annotate-injection.test.ts's differential (switch on vs off); this is the structural half: the ranking and cursor sources do not import the detector.
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const FILES = ["ranking-policy.ts", "cursor.ts", "query-context.ts", "scope-match.ts", "evidence.ts", "candidate-fusion.ts"];

describe("injection detector isolation (INV-I1)", () => {
  it.each(FILES)("%s neither imports the detector nor reads the verdict", (file) => {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    // A comment may mention the detector or the field; code must not import it or branch on it.
    const code = source.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    expect(code).not.toMatch(/injection-shapes|annotate-injection/);
    expect(code).not.toMatch(/\.injectionSuspected\b/);
  });
});

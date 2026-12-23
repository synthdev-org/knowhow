// Guard (review pass 4 #7): three hand-maintained copies of the known-source list must agree. Rule 14
// forbids accounts/ importing indexing/'s value, and the admin SPA cannot import either, so the
// composition root's package (the only place allowed to see every barrel) pins them together.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { INDEXING_POLICY_SOURCES } from "@knowhow/accounts";
import { bucketDedupSource, DEDUP_KNOWN_SOURCES } from "@knowhow/indexing";
import { describe, expect, it } from "vitest";

const sorted = (xs: Iterable<string>) => [...xs].sort();

describe("known indexing sources stay in sync", () => {
  it("accounts' INDEXING_POLICY_SOURCES equals indexing's dedup KNOWN_SOURCES", () => {
    expect(
      sorted(INDEXING_POLICY_SOURCES),
      "Update packages/accounts/src/app/indexing-policy.ts INDEXING_POLICY_SOURCES and packages/indexing/src/domain/dedup.ts KNOWN_SOURCES together",
    ).toEqual(sorted(DEDUP_KNOWN_SOURCES));
  });

  it("the admin panel's hardcoded SOURCES list equals INDEXING_POLICY_SOURCES", () => {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/admin/src/screens/indexing-policy/IndexingPolicyPanel.tsx");
    const match = /const SOURCES = \[([^\]]*)\] as const/.exec(readFileSync(file, "utf8"));
    expect(match, "SOURCES literal not found in IndexingPolicyPanel.tsx; update this guard").not.toBeNull();
    const panel = [...match![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    expect(sorted(panel), "Update SOURCES in packages/admin/src/screens/indexing-policy/IndexingPolicyPanel.tsx").toEqual(sorted(INDEXING_POLICY_SOURCES));
  });

  // docs/plans/plan-agent-notes.md A17: agent-notes is deliberately in none of the lists (policy API rejects it; dedup buckets it as "other").
  it("agent-notes is in no policy/dedup source list and buckets as other", () => {
    expect([...DEDUP_KNOWN_SOURCES]).not.toContain("agent-notes");
    expect([...INDEXING_POLICY_SOURCES]).not.toContain("agent-notes");
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/admin/src/screens/indexing-policy/IndexingPolicyPanel.tsx");
    expect(readFileSync(file, "utf8")).not.toMatch(/const SOURCES = \[[^\]]*agent-notes/);
    expect(bucketDedupSource("agent-notes")).toBe("other");
  });
});

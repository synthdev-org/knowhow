// Phase 1 golden (plan-conventions-pattern-catalog.md): the registry refactor is behaviour-preserving. The evidence bundles were dumped by the
// real BuildDeterministicEvidence from a snapshot of each repository BEFORE any Phase 1 code changed (Phase 0 V11: arm0-*.json lacks
// packageGraph and layering, so it cannot be rebuilt into a ClaimEvidence), and the expected claims are what the pre-refactor renderer produced.
// Byte-identity of the evidence stage itself over the same snapshots is a recorded offline procedure; this test pins claim ids, text, order and
// the suppressed list.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { assembleProfileClaims } from "./assemble-profile-claims.js";

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../test-fixtures/catalog-phase1/${name}.json`, import.meta.url), "utf8"));

describe("assembleProfileClaims over the frozen ARM-0 evidence", () => {
  it.each([
    ["knowhow", 12, 79],
    ["juice-shop", 7, 13],
  ])("%s: the same claims (ids, text, order) and the same suppressed list as before the registry", (repo, claims, suppressed) => {
    const evidence = fixture(`evidence-${repo}`) as Parameters<typeof assembleProfileClaims>[0];
    const out = assembleProfileClaims(evidence);
    expect(out.claims).toHaveLength(claims);
    expect(out.suppressed).toHaveLength(suppressed);
    expect(JSON.parse(JSON.stringify({ claims: out.claims, suppressed: out.suppressed }))).toEqual(fixture(`arm0-${repo}`));
  });
});

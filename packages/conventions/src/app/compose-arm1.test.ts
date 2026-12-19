import { describe, expect, it } from "vitest";

import { measureHypothesis } from "../domain/hypothesis-claims.js";
import type { RenderedClaim } from "../domain/render-claim.js";
import { syntheticCorpus } from "../testing/hypothesis-repo.js";
import { composeArm1Claims } from "./compose-arm1.js";
import type { ProfileClaim } from "./assemble-profile-claims.js";

const arm0 = (id: string, nonDiscoverable: boolean): ProfileClaim => ({ id: `claim:${id}`, evidenceItemId: id, kind: "file-conventions", text: id, quantifier: "all", numerator: 5, denominator: 5, examples: [], exampleKind: "exceptions", nonDiscoverable, name: "n", textSource: "default" }) satisfies RenderedClaim & { name: string; textSource: "default" };

describe("composeArm1Claims", () => {
  const kept = measureHypothesis({ scope: { kind: "files-in-role", role: "adapters" }, predicate: { op: "imports-any-of", targets: [{ t: "external", name: "pg" }] }, polarity: "holds" }, syntheticCorpus(), { packages: 6 });
  const rejected = measureHypothesis({ scope: { kind: "files-in-role", role: "ghost" }, predicate: { op: "imports-external" }, polarity: "holds" }, syntheticCorpus(), { packages: 6 });

  it("publishes the kept hypothesis claims first, then ARM-0's non-discoverable claims, and drops ARM-0's discoverable ones", () => {
    const out = composeArm1Claims([kept, rejected], [arm0("a", true), arm0("b", false), arm0("c", true)]);
    expect(out.claims.map((c) => c.id)).toEqual([kept.claim!.id, "claim:a", "claim:c"]);
    expect(out.claims[0]).toMatchObject({ name: "Measured relation", textSource: "default" });
    expect(out.droppedArm0).toEqual(["claim:b"]);
  });

  it("falls back to ARM-0's non-discoverable claims when there are no hypotheses", () => {
    expect(composeArm1Claims([], [arm0("a", true)]).claims.map((c) => c.id)).toEqual(["claim:a"]);
  });
});

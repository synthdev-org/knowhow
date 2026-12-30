// lexlegis law (property) (spec-shared-memory.md finding on dedup; LL4): the ingest fingerprint distinguishes every
// (visibility, owner) identity, so a re-ingest with a different visibility or owner is never skipped as unchanged and a
// private document never dedups into an org document or into another owner's identical private note. An identical
// re-ingest stays a no-op. `org` documents carry no owner (the table CHECK), so org stamps stay byte-identical to the
// pre-visibility ones (absent visibility == org).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { computeIngestFingerprint, contentSha256, decideDedup } from "../packages/indexing/src/domain/dedup.ts";
import type { DocumentVisibility, FingerprintInputs } from "../packages/indexing/src/domain/dtos.ts";

type Ident = { visibility: DocumentVisibility | undefined; owner: string | null; sharedAt?: string; groupId?: string };
const G1 = "11111111-1111-1111-1111-111111111111";
const G2 = "22222222-2222-2222-2222-222222222222";
const IDENTS: Ident[] = [
  { visibility: undefined, owner: null },
  { visibility: "org", owner: null },
  { visibility: "private", owner: "user:a" },
  { visibility: "private", owner: "user:b" },
  { visibility: "private", owner: "user:a|" },
  // A (re-)share stamps the sharer and time: a later sharedAt is a different identity, so a re-share is never skipped.
  { visibility: "org", owner: "user:a", sharedAt: "2026-12-27T10:00:00.000Z" },
  { visibility: "org", owner: "user:a", sharedAt: "2026-12-27T11:00:00.000Z" },
  // plan-memory-groups.md G2: retargeting identical text to another group (or from group to private/org) is a different identity.
  { visibility: "group", owner: "user:a", groupId: G1 },
  { visibility: "group", owner: "user:a", groupId: G2 },
  { visibility: "group", owner: "user:b", groupId: G1 },
  { visibility: "group", owner: null, groupId: G1 },
];
const canon = (i: Ident): string => (i.visibility === "group" ? `group:${i.owner}:${i.groupId}` : i.visibility === "private" ? `private:${i.owner}` : i.sharedAt ? `org:shared:${i.owner}:${i.sharedAt}` : "org");

const inputs = (content: string, i: Ident): FingerprintInputs => ({
  contentSha256: contentSha256(content),
  format: "markdown",
  contextDefaults: { scopes: ["note:x"], trustTier: 2, sensitivity: "internal" },
  assertedAt: "2026-01-01T00:00:00.000Z",
  embedderModel: "m",
  layerConfig: {},
  chunkerId: "default-v1",
  salt: "",
  ...(i.visibility !== undefined ? { visibility: i.visibility, ownerSubject: i.owner } : {}),
  ...(i.groupId ? { groupId: i.groupId } : {}),
  ...(i.sharedAt ? { sharedBy: i.owner, sharedAt: i.sharedAt } : {}),
});

class DedupFingerprintVisibilityLaw extends Law {
  pair?: { content: string; a: Ident; b: Ident };

  given() {}

  override runs() {
    return 300;
  }

  actions() {
    const ident = Gen.choice(IDENTS);
    return [
      action("compare", { content: Gen.choice(["alpha", "beta"]), a: ident, b: ident }, async ({ content, a, b }) => {
        this.pair = { content, a, b };
      }),
    ];
  }

  check(c: C) {
    if (!this.pair) return;
    const { content, a, b } = this.pair;
    const fa = computeIngestFingerprint(inputs(content, a));
    const fb = computeIngestFingerprint(inputs(content, b));
    const same = canon(a) === canon(b);
    c.verify((fa === fb) === same, `fingerprints ${same ? "differ" : "collide"} for ${canon(a)} vs ${canon(b)}`);
    // A stamp written under identity a must not dedup-skip a delivery under identity b unless they are the same identity.
    const state = { ingestFingerprint: fa, rowMatches: true, chunkCount: 3, documentId: "d1" };
    c.verify((decideDedup(fb, state).kind === "unchanged") === same, `dedup decision wrong for ${canon(a)} -> ${canon(b)}`);
  }
}

lawTest(() => new DedupFingerprintVisibilityLaw());

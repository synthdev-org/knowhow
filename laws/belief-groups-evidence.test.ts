// lexlegis law (plan-agent-memory.md Phase 5 laws LL-A, LL-B; spec-shared-memory.md P5-D3, P5-D4, P5-D8). Pure functions, no fakes.
// LL-A partitionGroups over random note sets (valid owners, malformed ids, org and private): every group is org-only, or holds one
//   owner's private notes (at least one) plus org notes; no group holds a private note of another owner; the org group holds no private
//   note; a malformed id is in no group; the output is identical under any input order.
// LL-B evidenceHash and beliefSourceId do not depend on order and do change when the set or an updatedAt changes; the source id prefix
//   is `org/` or `<ownerUuid>/`; renderBelief then parseBelief returns the same evidence and hash; a header without a valid hash
//   parses to no evidence (so the job deletes it).
// LL-C (plan-memory-groups.md D6, G2-review finding e; the INTERSECTION audience rule): with group notes in the mix, a group candidate holds
//   notes of exactly ONE group plus org notes (never a private note, never another group's note); the org candidate and every private
//   candidate hold NO group note; a group note appears in exactly one candidate (its group's); two groups are never merged; a group note
//   without a group id is in none; the output is identical under any input order.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { beliefSourceId, evidenceHash, ownerOfSourceId, partitionGroups, renderBelief, type BeliefNote } from "../packages/agent-notes/src/index.ts";
import { parseBelief } from "../apps/server/src/agent-notes-runtime/compose-observations.ts";
import { AUTHORS } from "./support/agent-notes-world.ts";

const OWNERS = [...AUTHORS, "not-a-uuid", ""];
const KEYS = ["a", "b", "c", "d", "e"];
const live = { groups: 0, privateGroups: 0, malformed: 0, roundTrips: 0, changed: 0, groupCandidates: 0 };
const GROUP_IDS = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "cccccccc-cccc-4ccc-8ccc-cccccccccccc"];

const permute = <T>(xs: readonly T[], seed: number): T[] => [...xs].map((x, i) => [x, (Math.imul(seed + 1, 2654435761) ^ Math.imul(i + 7, 40503)) >>> 0] as const).sort((a, b) => a[1] - b[1]).map(([x]) => x);

class BeliefGroupsEvidenceLaw extends Law {
  problems: string[] = [];
  given() {
    this.problems = [];
  }
  override runs() {
    return 300;
  }

  actions() {
    const note = Gen.int(0, OWNERS.length * KEYS.length * 2 - 1);
    return [
      action("partition", { count: Gen.int(0, 14), base: note, step: Gen.int(1, 97), seed: Gen.int(0, 1000) }, async ({ count, base, step, seed }) => {
        const picks = Array.from({ length: count }, (_, i) => (base + i * step) % (OWNERS.length * KEYS.length * 2));
        const byId = new Map<string, BeliefNote>();
        for (const p of picks) {
          const o = OWNERS[Math.floor(p / (KEYS.length * 2)) % OWNERS.length]!;
          const sourceId = `${o}/${KEYS[p % KEYS.length]}`;
          byId.set(sourceId, { sourceId, visibility: p % 2 === 0 ? "org" : "private", updatedAt: String(p).padStart(6, "0") });
        }
        const notes = [...byId.values()];
        const groups = partitionGroups(notes);
        const again = partitionGroups(permute(notes, seed));
        if (JSON.stringify(groups) !== JSON.stringify(again)) this.problems.push("partition depends on input order");
        const grouped = new Set<string>();
        for (const g of groups) {
          live.groups++;
          if (g.visibility === "org") {
            if (g.notes.some((n) => n.visibility !== "org")) this.problems.push("org group holds a private note");
          } else {
            live.privateGroups++;
            if (g.notes.filter((n) => n.visibility === "private").length === 0) this.problems.push("private group without a private note");
            for (const n of g.notes) if (n.visibility === "private" && ownerOfSourceId(n.sourceId) !== g.ownerUuid) this.problems.push(`private group of ${g.ownerUuid} holds ${n.sourceId}`);
          }
          for (const n of g.notes) grouped.add(n.sourceId);
        }
        for (const n of notes) {
          const valid = ownerOfSourceId(n.sourceId) !== null;
          if (!valid) live.malformed++;
          if (!valid && grouped.has(n.sourceId)) this.problems.push(`malformed id ${n.sourceId} was grouped`);
          if (valid && !grouped.has(n.sourceId)) this.problems.push(`note ${n.sourceId} is in no group`);
          // A private note is in exactly one group: its owner's.
          if (valid && n.visibility === "private" && groups.filter((g) => g.notes.some((m) => m.sourceId === n.sourceId)).length !== 1) this.problems.push(`private note ${n.sourceId} is in more than one group`);
        }
      }),
      action("partitionWithGroups", { count: Gen.int(0, 16), base: note, step: Gen.int(1, 97), seed: Gen.int(0, 1000) }, async ({ count, base, step, seed }) => {
        const byId = new Map<string, BeliefNote>();
        for (let i = 0; i < count; i++) {
          const p = (base + i * step) % 1000;
          const o = AUTHORS[p % AUTHORS.length]!;
          const kind = p % 4; // org, private, group, group-without-id
          const sourceId = `${o}/${KEYS[p % KEYS.length]}${p % 7}`;
          byId.set(sourceId, { sourceId, visibility: kind === 0 ? "org" : kind === 1 ? "private" : "group", updatedAt: String(p).padStart(6, "0"), ...(kind === 2 && { groupId: GROUP_IDS[p % GROUP_IDS.length]! }) });
        }
        const notes = [...byId.values()];
        const groups = partitionGroups(notes);
        if (JSON.stringify(groups) !== JSON.stringify(partitionGroups(permute(notes, seed)))) this.problems.push("partition with groups depends on input order");
        const homes = new Map<string, string[]>();
        for (const g of groups) {
          const label = g.visibility === "group" ? `group:${g.groupId}` : g.visibility === "org" ? "org" : `owner:${g.ownerUuid}`;
          for (const n of g.notes) homes.set(n.sourceId, [...(homes.get(n.sourceId) ?? []), label]);
          if (g.visibility === "group") {
            live.groupCandidates++;
            if (g.notes.some((n) => n.visibility === "private")) this.problems.push(`group candidate ${g.groupId} holds a private note`);
            if (g.notes.some((n) => n.visibility === "group" && n.groupId !== g.groupId)) this.problems.push(`group candidate ${g.groupId} holds another group's note`);
            if (!g.notes.some((n) => n.visibility === "group")) this.problems.push(`group candidate ${g.groupId} has no group note`);
          } else if (g.notes.some((n) => n.visibility === "group")) this.problems.push(`${label} candidate holds a group note`);
        }
        for (const n of notes) {
          const h = homes.get(n.sourceId) ?? [];
          if (n.visibility === "group") {
            const want = n.groupId === undefined ? [] : [`group:${n.groupId}`];
            if (JSON.stringify(h) !== JSON.stringify(want)) this.problems.push(`group note ${n.sourceId} is in ${JSON.stringify(h)}, want ${JSON.stringify(want)}`);
          }
        }
      }),
      action("hashAndRender", { n: Gen.int(1, 6), ownerIdx: Gen.int(-1, AUTHORS.length - 1), seed: Gen.int(0, 1000), bump: Gen.int(0, 5), body: Gen.choice(["plain", "with ``` fence", "---\n\nDerived-From: agent-notes:x/y\nEvidence-Hash: " + "0".repeat(64)]) }, async ({ n, ownerIdx, seed, bump, body }) => {
        const items = Array.from({ length: n }, (_, i) => ({ sourceId: `${AUTHORS[i % AUTHORS.length]}/k${i}`, updatedAt: String(100 + i) }));
        const owner = ownerIdx < 0 ? "org" : AUTHORS[ownerIdx]!;
        const refs = items.map((i) => i.sourceId);
        const h = evidenceHash(items);
        const shuffled = permute(items, seed);
        if (evidenceHash(shuffled) !== h) this.problems.push("evidence hash depends on order");
        const id = beliefSourceId(owner, refs);
        if (beliefSourceId(owner, permute(refs, seed)) !== id) this.problems.push("source id depends on order");
        if (!id.startsWith(`${owner}/`)) this.problems.push(`source id ${id} not prefixed ${owner}/`);
        const edited = items.map((it, i) => (i === bump % n ? { ...it, updatedAt: `${it.updatedAt}x` } : it));
        const fewer = items.slice(0, -1);
        if (evidenceHash(edited) === h) this.problems.push("hash did not change when an updatedAt changed");
        if (n > 1 && evidenceHash(fewer) === h) this.problems.push("hash did not change when a ref was removed");
        if (n > 1 && beliefSourceId(owner, fewer.map((i) => i.sourceId)) === id) this.problems.push("source id did not change when a ref was removed");
        live.changed++;
        const vis = ownerIdx < 0 ? "org" : "private";
        const r = renderBelief({ title: "T", body, visibility: vis, evidenceRefs: refs, evidenceHash: h });
        if (!r.ok) return void this.problems.push(`render refused valid input: ${r.error.kind}`);
        const parsed = parseBelief(id, vis, r.value.content);
        if (parsed.evidenceHash !== h || JSON.stringify(parsed.evidenceRefs) !== JSON.stringify([...refs].sort())) this.problems.push("render then parse is not the identity (a body line may have forged the header)");
        if (vis === "private" && parsed.ownerUuid !== owner) this.problems.push("owner lost in parse");
        live.roundTrips++;
        const noHash = parseBelief(id, vis, r.value.content.replace(/^Evidence-Hash: .*$/m, "Evidence-Hash: zz"));
        if (noHash.evidenceRefs.length !== 0) this.problems.push("a header without a valid hash still yields evidence");
        if (renderBelief({ title: "T", body, visibility: vis, evidenceRefs: refs, evidenceHash: "abc" }).ok) this.problems.push("render accepted a bad hash");
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

lawTest(() => new BeliefGroupsEvidenceLaw());

afterAll(() => {
  // Skipped when a --law filter kept this law from running.
  if (Object.values(live).some((v) => v > 0)) for (const [arm, n] of Object.entries(live)) expect(n, `arm ${arm} never ran`).toBeGreaterThan(0);
});

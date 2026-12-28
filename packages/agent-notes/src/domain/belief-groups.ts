// P5-D8 / plan Phase 5 visibility rule. Pure: which notes may be grouped together into one belief.
// Org notes form one tenant-wide candidate. Each owner's private notes (plus the org notes) form that owner's private candidate.
// A candidate never holds two owners' private notes, and the org candidate never holds a private note.
import type { NoteVisibility } from "./types.js";

export interface BeliefNote {
  /** `<authorUuid>/<key>` */
  sourceId: string;
  visibility: NoteVisibility;
  updatedAt: string;
}

export type BeliefGroupCandidate =
  | { visibility: "org"; ownerUuid?: undefined; notes: BeliefNote[] }
  | { visibility: "private"; ownerUuid: string; notes: BeliefNote[] };

const UUID_PREFIX = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/./;
export const ownerOfSourceId = (sourceId: string): string | null => UUID_PREFIX.exec(sourceId)?.[1] ?? null;

/** Notes with a malformed source id are dropped (a private note without a known owner can never be grouped). Output order is deterministic. */
export function partitionGroups(notes: readonly BeliefNote[]): BeliefGroupCandidate[] {
  const bySourceId = (a: BeliefNote, b: BeliefNote): number => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0);
  const org = notes.filter((n) => n.visibility === "org" && ownerOfSourceId(n.sourceId) !== null).sort(bySourceId);
  const priv = new Map<string, BeliefNote[]>();
  for (const n of notes) {
    const owner = n.visibility === "private" ? ownerOfSourceId(n.sourceId) : null;
    if (owner !== null) priv.set(owner, [...(priv.get(owner) ?? []), n]);
  }
  const out: BeliefGroupCandidate[] = org.length > 0 ? [{ visibility: "org", notes: org }] : [];
  for (const [owner, own] of [...priv.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) out.push({ visibility: "private", ownerUuid: owner, notes: [...own, ...org].sort(bySourceId) });
  return out;
}

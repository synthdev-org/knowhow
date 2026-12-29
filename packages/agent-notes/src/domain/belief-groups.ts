// P5-D8 / plan Phase 5 visibility rule, extended by plan-memory-groups.md D6 (the most restrictive audience of the evidence). Pure: which notes
// may be grouped together into one belief.
// Org notes form one tenant-wide candidate. Each owner's private notes (plus the org notes) form that owner's private candidate.
// Each group's notes (plus the org notes) form that group's candidate; two groups never share one (no common audience is expressible), and a
// private candidate never holds a group note. A candidate never holds two owners' private notes, and the org candidate holds neither a private nor a group note.
import type { NoteVisibility } from "./types.js";

export interface BeliefNote {
  /** `<authorUuid>/<key>` */
  sourceId: string;
  visibility: NoteVisibility;
  updatedAt: string;
  /** Set iff `visibility` is `group`; a group note without one is ungroupable and dropped (fail closed). */
  groupId?: string;
}

export type BeliefGroupCandidate =
  | { visibility: "org"; ownerUuid?: undefined; notes: BeliefNote[] }
  | { visibility: "private"; ownerUuid: string; notes: BeliefNote[] }
  | { visibility: "group"; groupId: string; ownerUuid?: undefined; notes: BeliefNote[] };

/** The audience a belief or candidate is for: `org`, an owner uuid, or `group:<groupId>`; one key per audience wherever evidence is looked up, and the owner part of a belief source id. */
export const audienceOf = (a: { ownerUuid?: string | undefined; groupId?: string | undefined }): string => (a.groupId !== undefined ? `group:${a.groupId}` : (a.ownerUuid ?? "org"));

const UUID_PREFIX = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/./;
export const ownerOfSourceId = (sourceId: string): string | null => UUID_PREFIX.exec(sourceId)?.[1] ?? null;

const bySourceId = (a: BeliefNote, b: BeliefNote): number => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0);
const byKey = ([a]: [string, unknown], [b]: [string, unknown]): number => (a < b ? -1 : a > b ? 1 : 0);

/** Groups the notes by a key; a null key drops the note. */
function bucket(notes: readonly BeliefNote[], keyOf: (n: BeliefNote) => string | null): Map<string, BeliefNote[]> {
  const out = new Map<string, BeliefNote[]>();
  for (const n of notes) {
    const key = keyOf(n);
    if (key !== null) out.set(key, [...(out.get(key) ?? []), n]);
  }
  return out;
}

/** Notes with a malformed source id are dropped (a private note without a known owner can never be grouped). Output order is deterministic. */
export function partitionGroups(notes: readonly BeliefNote[]): BeliefGroupCandidate[] {
  const org = notes.filter((n) => n.visibility === "org" && ownerOfSourceId(n.sourceId) !== null).sort(bySourceId);
  const priv = bucket(notes, (n) => (n.visibility === "private" ? ownerOfSourceId(n.sourceId) : null));
  const grp = bucket(notes, (n) => (n.visibility === "group" && ownerOfSourceId(n.sourceId) !== null ? (n.groupId ?? null) : null));
  const out: BeliefGroupCandidate[] = org.length > 0 ? [{ visibility: "org", notes: org }] : [];
  for (const [owner, own] of [...priv.entries()].sort(byKey)) out.push({ visibility: "private", ownerUuid: owner, notes: [...own, ...org].sort(bySourceId) });
  for (const [groupId, own] of [...grp.entries()].sort(byKey)) out.push({ visibility: "group", groupId, notes: [...own, ...org].sort(bySourceId) });
  return out;
}

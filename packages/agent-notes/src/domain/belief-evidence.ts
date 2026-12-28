// P5-D3 to P5-D5. Pure evidence handling: which refs still count, the unchanged-set hash and the belief's identity.
import { createHash } from "node:crypto";

import { isDisputeRef, MAX_DISPUTES } from "./grammar.js";
import { AGENT_NOTES_SOURCE } from "./scope.js";

export interface EvidenceNote {
  updatedAt: string;
  expiresAt?: string;
  /** Stored document: header, rule, fenced body. */
  content: string;
}
export type EvidenceDropReason = "forgotten" | "disputed" | "expired";
export interface EvidenceResult {
  /** Surviving refs with their `updatedAt`, sorted by ref. */
  kept: { sourceId: string; updatedAt: string }[];
  dropped: Record<EvidenceDropReason, number>;
  /** `Disputes:` entries that were not well-formed note refs, or beyond MAX_DISPUTES (author-controlled text, so counted, never trusted). */
  ignoredDisputeEntries: number;
}

const SPLIT = "\n\n---\n\n";
/** Refs a stored note disputes. Reads the header only (the body is fenced, author text), so a body line cannot forge a dispute. */
export function parseDisputes(content: string): { refs: string[]; ignored: number } {
  const header = content.split(SPLIT, 1)[0] ?? "";
  const line = header.split("\n").find((l) => l.startsWith("Disputes: "));
  if (line === undefined) return { refs: [], ignored: 0 };
  const entries = line.slice("Disputes: ".length).split(", ");
  const prefix = `${AGENT_NOTES_SOURCE}:`;
  const refs = entries.slice(0, MAX_DISPUTES).filter((e) => e.startsWith(prefix) && isDisputeRef(e.slice(prefix.length))).map((e) => e.slice(prefix.length));
  return { refs, ignored: entries.length - refs.length };
}

/**
 * `read` holds the current stored state of every note the run read (null or missing = forgotten). A note is dropped when absent,
 * expired (`expiresAt <= now`) or disputed by another note in `read`. A note never disputes itself.
 * `disputesFrom` limits whose `Disputes:` header counts (the belief's audience): a private note must not suppress evidence of a belief its author cannot see.
 */
export function evidenceFilter(refs: readonly string[], read: ReadonlyMap<string, EvidenceNote | null>, now: number, disputesFrom: (id: string) => boolean = () => true): EvidenceResult {
  const disputed = new Set<string>();
  let ignored = 0;
  for (const [id, note] of read) {
    if (note === null || !disputesFrom(id)) continue;
    const d = parseDisputes(note.content);
    ignored += d.ignored;
    for (const r of d.refs) if (r !== id) disputed.add(r);
  }
  const dropped = { forgotten: 0, disputed: 0, expired: 0 };
  const kept: EvidenceResult["kept"] = [];
  for (const id of [...new Set(refs)].sort()) {
    const note = read.get(id) ?? null;
    if (note === null) dropped.forgotten++;
    else if (note.expiresAt !== undefined && Date.parse(note.expiresAt) <= now) dropped.expired++;
    else if (disputed.has(id)) dropped.disputed++;
    else kept.push({ sourceId: id, updatedAt: note.updatedAt });
  }
  return { kept, dropped, ignoredDisputeEntries: ignored };
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/** sha256 hex over the sorted (sourceId, updatedAt) pairs: order-independent, changes when a note is edited or the set changes. */
export const evidenceHash = (items: readonly { sourceId: string; updatedAt: string }[]): string =>
  sha(items.map((i) => `${i.sourceId}\t${i.updatedAt}`).sort().join("\n"));

/** P5-D3: `org/<hash>` or `<ownerUuid>/<hash>`; hash is the first 32 hex of sha256 over the sorted refs. */
export const beliefSourceId = (owner: string | "org", refs: readonly string[]): string => `${owner}/${sha([...new Set(refs)].sort().join("\n")).slice(0, 32)}`;

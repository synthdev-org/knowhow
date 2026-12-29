// Capture proposals (docs/plans/plan-memory-auto-capture.md Phase 1, docs/specs/spec-shared-memory.md "Capture proposals"):
// a LOCAL queue of candidate notes the member reviews one by one. Nothing here touches the network; the queue never
// leaves the machine until `proposals accept <id>` (a person at a terminal) calls the ordinary `remember` path. Pure types and rules.
export const MAX_TITLE_CHARS = 120;
export const MAX_BODY_CHARS = 2000;
export const MAX_QUEUE = 20;
export const MAX_PER_SESSION = 5;
export const MAX_PER_DAY = 10;
export const TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const MAX_FILE_BYTES = 128 * 1024;
export const PREVIEW_CHARS = 200;
export const PROPOSAL_ID = /^[0-9a-f]{8}$/;

export interface Proposal {
  id: string;
  title: string;
  body: string;
  repo?: string;
  session?: string;
  createdAt: number;
  /** Set when the candidate carried a keyword-shaped secret that was redacted; shown on every review surface. */
  warning?: string;
}

export interface QueueFile {
  version: 1;
  items: Proposal[];
  /** Candidates queued per UTC day; survives reject so a loop of propose/reject cannot bypass the cap. */
  daily: { day: string; count: number };
}

export const emptyQueue = (): QueueFile => ({ version: 1, items: [], daily: { day: "", count: 0 } });

/** The store runs `fn` on the current queue under an exclusive lock and persists the queue `fn` returns. */
export interface ProposalStorePort {
  update<T>(fn: (queue: QueueFile) => { queue: QueueFile; result: T }): Promise<T>;
}

/** Expired items are deleted without notice on every run. */
export function sweepExpired(queue: QueueFile, now: number): QueueFile {
  return { ...queue, items: queue.items.filter((p) => now - p.createdAt < TTL_MS) };
}

export type AdmitOutcome =
  | { status: "queued"; id: string; evicted: number }
  | { status: "duplicate"; id: string }
  | { status: "session_cap" }
  | { status: "day_cap" };

export function admit(queue: QueueFile, candidate: Omit<Proposal, "id" | "createdAt">, now: number, newId: () => string): { queue: QueueFile; outcome: AdmitOutcome } {
  const swept = sweepExpired(queue, now);
  const dup = swept.items.find((p) => p.title === candidate.title && p.body === candidate.body);
  if (dup) return { queue: swept, outcome: { status: "duplicate", id: dup.id } };
  const day = new Date(now).toISOString().slice(0, 10);
  const count = swept.daily.day === day ? swept.daily.count : 0;
  if (count >= MAX_PER_DAY) return { queue: swept, outcome: { status: "day_cap" } };
  if (candidate.session !== undefined && swept.items.filter((p) => p.session === candidate.session).length >= MAX_PER_SESSION) {
    return { queue: swept, outcome: { status: "session_cap" } };
  }
  let id = newId();
  for (let n = 0; swept.items.some((p) => p.id === id) && n < 20; n++) id = newId();
  if (swept.items.some((p) => p.id === id)) return { queue: swept, outcome: { status: "day_cap" } };
  const items = [...swept.items, { ...candidate, id, createdAt: now }].sort((a, b) => a.createdAt - b.createdAt);
  const evicted = Math.max(0, items.length - MAX_QUEUE);
  return { queue: { version: 1, items: items.slice(evicted), daily: { day, count: count + 1 } }, outcome: { status: "queued", id, evicted } };
}

/** `capture/<slug>` (spec D9). The slug is the title squeezed into the note-key grammar; the id keeps it unique and non-empty. */
export function captureKey(p: Pick<Proposal, "id" | "title">): string {
  const slug = p.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
  return `capture/${slug === "" ? "" : `${slug}-`}${p.id}`;
}

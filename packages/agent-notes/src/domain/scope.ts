/* eslint-disable security/detect-unsafe-regex -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Source, reserved container ref and the scopes allow-list (spec-agent-notes.md D2, D3, R12).
// The allow-list is exported for the composition root to hand to the runtime; the runtime never imports this module.

export const AGENT_NOTES_SOURCE = "agent-notes";
/** Derived belief documents (spec-shared-memory.md P5-D1): a separate source so note counts, caps and forget-all never see them. */
export const AGENT_BELIEFS_SOURCE = "agent-beliefs";
export const AGENT_BELIEFS_CONTAINER_REF = "agent-beliefs";
/** Origin label on a belief hit (unverified marking). */
export const AGENT_BELIEF_ORIGIN = "agent_belief";
/** Reserved container ref (D2): webhook container creation rejects it; `main.ts` dispatches defaults on it. */
export const AGENT_NOTES_CONTAINER_REF = "agent-notes";

// D3: one anchored pattern for a single-entry array. JS `$` (no `m` flag) matches only at end of input.
const NOTE_SCOPE_RE = /^note:(?:[a-z0-9][a-z0-9._-]{0,99}(?:\/[a-z0-9][a-z0-9._-]{0,99})?|_)$/;

/** True only for exactly one `note:<slug>` / `note:_` entry; never `global`, `project:`, `group:` or several entries. */
export const agentNotesScopesAllowed = (scopes: readonly string[]): boolean =>
  scopes.length === 1 && typeof scopes[0] === "string" && NOTE_SCOPE_RE.test(scopes[0]);

const GROUP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OWNER_RE = /^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Runtime `visibilityAllowed` (ingest and delivery): a known visibility and an owner that is a `user:<uuid>`; never defaulted. */
/** The owner must also be the author prefix of the note's source id (`<author uuid>/<key>`), so Forget/Get by that prefix can always reach it. */
/** `sharedBy`, when set, must be the owner and the note must be org (only the owner shares, and only into org). */
/** plan-memory-groups.md D5: `group` needs a uuid `groupId` and no share stamp; org and private must carry none. Membership itself is the async `groupAllowed` check. */
export const agentNotesVisibilityAllowed = (visibility: string, ownerSubject: string | null, sourceId: string, sharedBy?: string | null, groupId?: string | null): boolean =>
  (visibility === "org" || visibility === "private" || visibility === "group") &&
  ownerSubject !== null &&
  OWNER_RE.test(ownerSubject) &&
  sourceId.startsWith(`${ownerSubject.slice("user:".length)}/`) &&
  shareStampAllowed(visibility, ownerSubject, sharedBy) &&
  groupIdAllowed(visibility, groupId);

const shareStampAllowed = (visibility: string, ownerSubject: string, sharedBy: string | null | undefined): boolean =>
  sharedBy === undefined || sharedBy === null || (sharedBy === ownerSubject && visibility === "org");

const groupIdAllowed = (visibility: string, groupId: string | null | undefined): boolean =>
  visibility === "group" ? typeof groupId === "string" && GROUP_ID_RE.test(groupId) : groupId === undefined || groupId === null;

/** The scope tag the module computes from a validated repo (R12). */
export const noteScopesFor = (repo: string | undefined): string[] => [`note:${repo ?? "_"}`];

/** The scope tag of an already-stored note document, from its `Repo:` header line (re-pushes keep a note's scope without parsing it back into fields). */
export const noteScopesOfStored = (content: string): string[] => noteScopesFor(/^Repo: (.*)$/m.exec(content.split("\n\n---\n\n")[0] ?? "")?.[1]);

/** Context defaults for the reserved container (D2, R12): never `global`/`project:`, never payload-derived. A fresh object per call. */
export const agentNotesContextDefaults = (): { scopes: string[]; trustTier: 3; sensitivity: "internal" } => ({
  scopes: ["note:_"],
  trustTier: 3,
  sensitivity: "internal",
});

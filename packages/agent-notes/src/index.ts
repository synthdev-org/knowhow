// Barrel (architecture rule 14): the module's importable surface is exactly these names.

export { AGENT_NOTES_CONTAINER_REF, AGENT_NOTES_SOURCE, agentNotesContextDefaults, agentNotesScopesAllowed, noteScopesFor } from "./domain/scope.js";
export { InvalidNoteCursorError, type NoteCatalog, type NoteCatalogItem, type NoteInboxStatus, type NotePusher, type NoteSyncEvent } from "./domain/ports.js";
export type { NoteError, NoteFields, Result } from "./domain/types.js";
export { DEFAULT_NOTE_CAPS, type NoteCaps } from "./domain/grammar.js";

export { DEFAULT_NOTES_LIMITS, type NotesLimits, type NotesLogger } from "./app/config.js";
export { RememberNote, type RememberInput, type RememberNoteDeps, type RememberResult } from "./app/remember-note.js";
export { ForgetNote, type ForgetInput } from "./app/forget-note.js";
export { GetNote, type NoteState } from "./app/get-note.js";
export { ListNotes, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, type ListNotesInput, type NoteListItem, type NoteListing } from "./app/list-notes.js";

// Adapters and the listener (Phase 3).
export { agentNotesSourcedPushSource, RuntimeNoteInboxStatus, RuntimeNotePusher } from "./adapters/runtime/runtime-adapters.js";
export { IndexingNoteCatalog } from "./adapters/indexing/indexing-note-catalog.js";
export { AgentKeyAuthenticator, type NotesAuthenticator, type NotesAuthResult } from "./adapters/identity/agent-key-authenticator.js";
export { TokenBucketRateLimiter, type TokenBucketConfig } from "./adapters/http/rate-limiter.js";
export { FailureLimiter } from "./adapters/http/failure-limiter.js";
export { clientIpFrom } from "./adapters/http/client-ip.js";
export { noopNotesMetrics, type NotesMetrics, type RejectedReason } from "./adapters/http/notes-metrics.js";
export { createNotesServer, MAX_REQUEST_BODY_BYTES, type NotesServerDeps, type NotesServerOptions } from "./adapters/http/notes-server.js";

/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
import { DEFAULT_NOTE_CAPS, type NoteCaps } from "../domain/grammar.js";
import { NOTE_CHUNK_TOKEN_BUDGET } from "../domain/estimate-tokens.js";

/** Volume limits (R4, R19-R19b) and clock/log seams shared by the use cases. Defaults are the spec's. */
export interface NotesLimits {
  tenantCap: number;
  authorCap: number;
  inboxMax: number;
  /** Max age of a cached count (R19). */
  countCacheTtlMs: number;
  /** `retry_after_s` on `unavailable` and `inbox_backlog`. */
  retryAfterS: number;
  caps: NoteCaps;
  /** Estimated-token budget of one rendered note (R20a). */
  chunkTokenBudget: number;
}

export const DEFAULT_NOTES_LIMITS: NotesLimits = {
  tenantCap: 5000,
  authorCap: 500,
  inboxMax: 1000,
  countCacheTtlMs: 5000,
  retryAfterS: 30,
  caps: DEFAULT_NOTE_CAPS,
  chunkTokenBudget: NOTE_CHUNK_TOKEN_BUDGET,
};

export interface NotesLogger {
  /** Never pass a body or a secret. */
  warn(event: string, fields: Record<string, unknown>): void;
  info(event: string, fields: Record<string, unknown>): void;
}

export const noopLogger: NotesLogger = { warn: () => undefined, info: () => undefined };

export const noteSourceId = (authorUuid: string, key: string): string => `${authorUuid}/${key}`;

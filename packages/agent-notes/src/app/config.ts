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
  /** Days a note lives when `ttlDays` is not given on remember; unset = never expires. Config-driven, read at the composition root. */
  defaultTtlDays?: number;
}

/** Upper bound of a per-note `ttlDays`. */
export const MAX_TTL_DAYS = 3650;
export const DAY_MS = 86_400_000;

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
  /** Per-item detail (one line per note); optional so existing loggers stay valid. */
  debug?(event: string, fields: Record<string, unknown>): void;
}

export const noopLogger: NotesLogger = { warn: () => undefined, info: () => undefined };

export const ownerSubjectOf = (authorUuid: string): string => `user:${authorUuid}`;

export const noteSourceId = (authorUuid: string, key: string): string => `${authorUuid}/${key}`;

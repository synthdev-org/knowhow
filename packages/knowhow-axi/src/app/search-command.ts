// `knowhow_search` orchestration (docs/specs/spec-knowhow-axi.md R0.1;
// docs/plans/plan-deliver-axi-cli.md Phase 1 step 13, Phase 2). Composes
// `domain/config.ts`'s pure resolution with `adapters/mcp-client.ts`'s call,
// mapping every typed error either can throw onto its documented exit code
// (`domain/exit-codes.ts`). Never calls `process.exit` or writes to the
// real `process.stdout`/`stderr` itself — returns the exit code and output
// text for `cli.ts` to actually emit, so this function stays a pure-ish,
// unit-testable async function with a faked `mcpClient`, per rule-testing
// rule 4 and this plan's own cited precedent,
// `apps/server/src/tooling/wiki-admin-cli.ts`'s `run(argv, deps):
// Promise<number>`.
//
// `deps.mcpClient` is a FACTORY (`(config: ResolvedConfig) => McpClientPort`),
// not an already-built client — `createMcpClient` from `adapters/mcp-client.ts`
// is structurally exactly this shape (`McpClientConfig` and `ResolvedConfig`
// share the same three fields). This lets `execute` itself own "resolve
// config, then build the client for that resolved config" as one composed
// step, matching the plan's "composing config.ts's resolution + mcp-client.ts's
// call" description, while `cli.ts` still owns the actual wiring (which
// concrete factory/flags/env to inject) per architecture rule 5.
//
// Phase 2 rendering wiring (docs/specs/spec-knowhow-axi.md R1-R3/R5/R9):
// `options.json` bypasses all of the below and returns the untouched raw
// tool response, exactly Phase 1's behavior (R1.1). Otherwise, the
// successful response's `structuredContent` (the parsed wire JSON — see
// `packages/mcp-server/src/adapters/http/tool-registrations.ts`'s
// `successResult`, which always populates `structuredContent` with the
// plain object regardless of `response_format`) is run through the pure
// `domain/` rendering helpers (`field-narrowing.ts`, `suggested-next.ts`,
// `render-format.ts`) to build the final structure, THEN — here in `app/`,
// one level above `domain/`, where composing a domain result with an
// adapter call belongs (architecture rule 2: domain must not depend on
// adapters) — `adapters/toon-encoding.ts`'s `encodeToon` renders it to the
// final stdout string.
//
// The config-resolution/mcp-client-call/error-mapping boilerplate around
// this is shared with `fetch-command.ts`/`related-command.ts` via
// `query-command.ts`'s `runQueryCommand` — this file only defines the tool
// name, wire args, and rendering.
import { DEFAULT_CONTENT_PREVIEW_CHARS } from "@knowhow/content-preview";

import { noteScopeFor } from "../domain/note-scope.js";
import { renderFactContextField } from "../domain/field-narrowing.js";
import { assembleSuggestionLines, formatResultCount, formatTruncationIndicator } from "../domain/render-format.js";
import { suggestedNextLines } from "../domain/suggested-next.js";
import { runQueryCommand, type CommandResult, type QueryCommandDeps, type RenderOptions } from "./query-command.js";

export interface SearchArgs {
  query: string;
  /** `--repo`: becomes `query_context.scopes = ["note:<slug>"]` so notes about that repo rank higher (spec-agent-notes.md D3). */
  repo?: string;
}

export type SearchCommandDeps = QueryCommandDeps;
export type { CommandResult, RenderOptions };

function renderSearchResult(item: Record<string, unknown>, options: RenderOptions): Record<string, unknown> {
  const factContext = renderFactContextField(item.fact_context, options);

  if (options.full) {
    // R2.3 — "everything returned" for a list row, content untouched (R3.2
    // bypasses truncation; `fact_context` narrowing is still governed
    // independently by `--full-context`, per this plan's own "both flags
    // work independently" instruction).
    return { ...item, fact_context: factContext };
  }

  const truncated = Boolean(item.content_truncated);
  const fullLength = Number(item.content_full_length ?? 0);
  // mcp-server's search-tool.ts always calls truncateContent with no
  // maxChars override, so a truncated result's `content` is, by
  // construction, exactly DEFAULT_CONTENT_PREVIEW_CHARS code points long —
  // no need to re-walk the already-received string to learn that
  // (code-review finding; mirrors truncateContent's own previewLength).
  const indicator = formatTruncationIndicator({
    content: String(item.content ?? ""),
    truncated,
    fullLength,
    previewLength: truncated ? DEFAULT_CONTENT_PREVIEW_CHARS : fullLength,
  });

  return {
    ref: item.ref,
    content: indicator === undefined ? item.content : `${String(item.content)} ${indicator}`,
    score: item.score,
    fact_context: factContext,
    // R20d: the default view must keep the unverified marking; keys are absent on other sources, so their rows are unchanged.
    ...(item.unverified === true && { unverified: true, ...(typeof item.origin === "string" && { origin: item.origin }) }),
    // plan-rag-gaps-2026-12.md Phase 1: present only when the caller sent scopes.
    ...(typeof item.scope_match === "string" && { scope_match: item.scope_match }),
    // plan-rag-gaps-2026-12.md Phase 5: advisory, present only when the server flagged the hit.
    ...(item.injection_suspected === true && { injection_suspected: true }),
  };
}

function isEvidence(value: unknown): value is { level: string; reasons: string[] } {
  const v = value as { level?: unknown; reasons?: unknown } | null;
  return typeof v === "object" && v !== null && typeof v.level === "string" && Array.isArray(v.reasons) && v.reasons.every((r) => typeof r === "string");
}

function renderSearchOutput(raw: Record<string, unknown>, options: RenderOptions): Record<string, unknown> {
  const items = Array.isArray(raw.results) ? (raw.results as Record<string, unknown>[]) : [];
  const perResultLines: string[][] = [];

  const results = items.map((item) => {
    const hasRelatedEntities = Array.isArray(item.related_entities) && item.related_entities.length > 0;
    const lines = suggestedNextLines({
      resultKind: "search-result",
      ref: String(item.ref),
      contentTruncated: Boolean(item.content_truncated),
      hasRelatedEntities,
    });
    if (lines !== undefined) {
      perResultLines.push(lines);
    }
    return renderSearchResult(item, options);
  });

  return {
    result_count: formatResultCount(results.length),
    ...(typeof raw.in_scope_count === "number" && { in_scope_count: raw.in_scope_count }),
    // plan-rag-gaps-2026-12.md Phase 4: advisory; absent unless the server exposes it.
    ...(isEvidence(raw.evidence) && { evidence: raw.evidence }),
    results,
    has_more: raw.has_more ?? false,
    next_cursor: raw.next_cursor ?? null,
    suggestions: assembleSuggestionLines(perResultLines),
  };
}

export async function execute(
  args: SearchArgs,
  deps: SearchCommandDeps,
  options: RenderOptions = {},
): Promise<CommandResult> {
  const scope = noteScopeFor(args.repo);
  return runQueryCommand(deps, "knowhow_search", { query: args.query, ...(scope !== undefined && { query_context: { scopes: [scope] } }) }, options, renderSearchOutput);
}

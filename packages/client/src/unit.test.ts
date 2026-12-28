import { describe, expect, it } from "vitest";

import { fromEnv, parseServiceUrl, resolveTimeout } from "./config.js";
import { KnowhowAuthError, KnowhowConfigError, KnowhowNotesError, KnowhowRateLimitError, KnowhowResponseShapeError, KnowhowScopeError, KnowhowServerError, KnowhowToolError } from "./errors.js";
import { classifyEdgeFailure, unwrapToolResult } from "./mcp.js";
import { classifyNotesFailure, encodeKey } from "./notes.js";
import type { NoteListItem, NoteState, RememberResult } from "./types.js";
import { isFetchableRef, isRef, parseRef } from "./ref.js";

const UUID = "123e4567-e89b-12d3-a456-426614174000";

describe("refs", () => {
  it("parses every kind with a uuid", () => {
    expect(parseRef(`chunk:${UUID}`)).toEqual({ kind: "chunk", id: UUID });
    expect(parseRef(`entity:${UUID}`)?.kind).toBe("entity");
  });
  it("rejects unknown prefixes and malformed ids", () => {
    expect(parseRef("note:abc")).toBeUndefined();
    expect(parseRef("doc:not-a-uuid")).toBeUndefined();
    expect(parseRef("nocolon")).toBeUndefined();
  });
  it("tells fetchable refs from entity refs", () => {
    expect(isRef(`entity:${UUID}`)).toBe(true);
    expect(isFetchableRef(`entity:${UUID}`)).toBe(false);
    expect(isFetchableRef(`prop:${UUID}`)).toBe(true);
    expect(isFetchableRef(42)).toBe(false);
  });
});

describe("config", () => {
  it("allows https and loopback http only", () => {
    expect(parseServiceUrl("https://kh.example/mcp", "baseUrl").hostname).toBe("kh.example");
    expect(() => parseServiceUrl("http://localhost:3600/mcp", "baseUrl")).not.toThrow();
    expect(() => parseServiceUrl("http://[::1]:3600/mcp", "baseUrl")).not.toThrow();
    expect(() => parseServiceUrl("http://kh.example/mcp", "baseUrl")).toThrow(KnowhowConfigError);
    expect(() => parseServiceUrl("ftp://localhost/x", "baseUrl")).toThrow(KnowhowConfigError);
    expect(() => parseServiceUrl("nonsense", "baseUrl")).toThrow(KnowhowConfigError);
  });
  it("rejects a URL that carries credentials", () => {
    expect(() => parseServiceUrl("https://user:pw@kh.example/mcp", "baseUrl")).toThrow(KnowhowConfigError);
    expect(() => parseServiceUrl("https://:pw@kh.example/mcp", "baseUrl")).toThrow(KnowhowConfigError);
  });
  it("falls back to 15s for a bad timeout", () => {
    expect(resolveTimeout(NaN)).toBe(15000);
    expect(resolveTimeout(-1)).toBe(15000);
    expect(resolveTimeout(200)).toBe(200);
  });
  it("fromEnv reads the knowhow-axi names from the env it is given", () => {
    const o = fromEnv({ KNOWHOW_MCP_URL: "https://h/mcp", KNOWHOW_API_KEY: "k", KNOWHOW_NOTES_URL: "https://h/agent-notes", KNOWHOW_NOTES_KEY: "n", KNOWHOW_AXI_TIMEOUT_MS: "2000" });
    expect(o).toEqual({ baseUrl: "https://h/mcp", apiKey: "k", notesUrl: "https://h/agent-notes", notesKey: "n", timeoutMs: 2000 });
  });
  it("fromEnv names the missing variable without echoing values", () => {
    expect(() => fromEnv({ KNOWHOW_API_KEY: "secret" })).toThrow("KNOWHOW_MCP_URL");
    expect(() => fromEnv({ KNOWHOW_MCP_URL: "https://h/mcp" })).toThrow("KNOWHOW_API_KEY");
  });
});

describe("unwrapToolResult", () => {
  it("prefers structuredContent", () => {
    expect(unwrapToolResult({ structuredContent: { a: 1 }, content: [{ type: "text", text: '{"a":2}' }] })).toEqual({ a: 1 });
  });
  it("falls back to the JSON text block", () => {
    expect(unwrapToolResult({ content: [{ type: "text", text: '{"a":2}' }] })).toEqual({ a: 2 });
  });
  it("throws a shape error when neither parses", () => {
    expect(() => unwrapToolResult({ content: [{ type: "text", text: "not json" }] })).toThrow(KnowhowResponseShapeError);
    expect(() => unwrapToolResult("x")).toThrow(KnowhowResponseShapeError);
  });
  it("turns isError into a ToolError carrying details", () => {
    const err = (() => {
      try {
        unwrapToolResult({ isError: true, content: [{ type: "text", text: JSON.stringify({ error_code: "AMBIGUOUS_REFERENCE", message: "many", candidates: [{ ref: "entity:x", type: "t" }] }) }] });
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(KnowhowToolError);
    expect((err as KnowhowToolError).errorCode).toBe("AMBIGUOUS_REFERENCE");
    expect((err as KnowhowToolError).details).toEqual({ candidates: [{ ref: "entity:x", type: "t" }] });
  });
  it("tolerates an isError body that is not JSON", () => {
    expect(() => unwrapToolResult({ isError: true, content: [{ type: "text", text: "boom" }] })).toThrow(KnowhowToolError);
  });
});

describe("edge failure classification", () => {
  const f = (status: number, body: unknown = undefined, retryAfter: string | null = null) => classifyEdgeFailure({ status, body, retryAfter });
  it("maps 401, 403, 404, 429, 5xx", () => {
    expect(f(401, { error: "unauthenticated" })).toBeInstanceOf(KnowhowAuthError);
    expect((f(403, { error: "tenant_unusable" }) as KnowhowScopeError).reason).toBe("tenant_unusable");
    expect(f(404)).toBeInstanceOf(KnowhowConfigError);
    expect((f(429, undefined, "7") as KnowhowRateLimitError).retryAfterS).toBe(7);
    expect(f(500, { error: "internal_error" })).toBeInstanceOf(KnowhowServerError);
  });
  it("defaults and caps Retry-After", () => {
    expect((f(429) as KnowhowRateLimitError).retryAfterS).toBe(5);
    expect((f(429, undefined, "999999") as KnowhowRateLimitError).retryAfterS).toBe(3600);
  });
  it("marks only rate-limit and server errors retryable", () => {
    expect(f(401).retryable).toBe(false);
    expect(f(429).retryable).toBe(true);
    expect(f(503).retryable).toBe(true);
  });
});

describe("notes", () => {
  it("encodes a key as one path segment", () => {
    expect(encodeKey("payments/retry-policy")).toBe("payments%2Fretry-policy");
    expect(encodeKey("..")).toBe("%2E%2E");
  });
  it("types the optional visibility on remember results, list items and note state", () => {
    const r: RememberResult = { status: "accepted", key: "k", expected_searchable_within_s: 1, visibility: "private", visibility_floor: "internal", next: [] };
    const i: NoteListItem = { id: "1", key: "k", title: "t", author: "a", updated_at: "now", visibility: "org" };
    const s: NoteState = { key: "k", state: "indexed", visibility: "private" };
    expect([r.visibility, i.visibility, s.visibility]).toEqual(["private", "org", "private"]);
  });
  it("maps statuses to typed errors", () => {
    expect(classifyNotesFailure(401, { error_code: "unauthenticated" }, null)).toBeInstanceOf(KnowhowAuthError);
    expect(classifyNotesFailure(403, { error_code: "tenant_unusable" }, null)).toBeInstanceOf(KnowhowScopeError);
    expect((classifyNotesFailure(429, { error_code: "inbox_backlog", retry_after_s: 30 }, "1") as KnowhowRateLimitError).retryAfterS).toBe(30);
    expect(classifyNotesFailure(503, { error_code: "unavailable" }, null)).toBeInstanceOf(KnowhowServerError);
  });
  it("keeps validation details on a NotesError", () => {
    const e = classifyNotesFailure(422, { error_code: "possible_secret", message: "looks like a key", field: "body", retryable: false, suggested_next: ["remove it"], pattern: "aws" }, null) as KnowhowNotesError;
    expect(e).toBeInstanceOf(KnowhowNotesError);
    expect(e).toMatchObject({ status: 422, errorCode: "possible_secret", field: "body", suggestedNext: ["remove it"], extra: { pattern: "aws" } });
  });
});

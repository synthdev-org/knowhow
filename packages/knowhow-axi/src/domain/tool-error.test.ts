import { describe, expect, it } from "vitest";

import {
  exitCodeForToolError,
  parseToolErrorBody,
  parseToolErrorFromResult,
  renderToolErrorStderr,
  type ParsedToolError,
} from "./tool-error.js";

describe("parseToolErrorBody", () => {
  it("parses a well-formed NOT_FOUND body", () => {
    const text = JSON.stringify({ error_code: "NOT_FOUND", message: 'ref "doc:xyz" not found' });

    expect(parseToolErrorBody(text)).toEqual({ errorCode: "NOT_FOUND", message: 'ref "doc:xyz" not found' });
  });

  it("parses a well-formed AMBIGUOUS_REFERENCE body, ignoring extra fields like candidates", () => {
    const text = JSON.stringify({
      error_code: "AMBIGUOUS_REFERENCE",
      message: "entity_ref is ambiguous",
      candidates: [{ ref: "entity:1", type: "org" }],
    });

    expect(parseToolErrorBody(text)).toEqual({ errorCode: "AMBIGUOUS_REFERENCE", message: "entity_ref is ambiguous" });
  });

  it("parses a well-formed INVALID_ARGUMENT body", () => {
    const text = JSON.stringify({ error_code: "INVALID_ARGUMENT", message: "depth must be between 1 and 5" });

    expect(parseToolErrorBody(text)).toEqual({ errorCode: "INVALID_ARGUMENT", message: "depth must be between 1 and 5" });
  });

  it("returns undefined for unparseable JSON", () => {
    expect(parseToolErrorBody("not json")).toBeUndefined();
  });

  it("returns undefined when error_code is missing", () => {
    expect(parseToolErrorBody(JSON.stringify({ message: "oops" }))).toBeUndefined();
  });

  it("returns undefined for an unrecognized error_code (not one of the three tool-error kinds)", () => {
    expect(parseToolErrorBody(JSON.stringify({ error_code: "SOMETHING_ELSE", message: "oops" }))).toBeUndefined();
  });

  it("returns undefined when message is not a string", () => {
    expect(parseToolErrorBody(JSON.stringify({ error_code: "NOT_FOUND", message: 42 }))).toBeUndefined();
  });

  it("returns undefined for a JSON array (not a record)", () => {
    expect(parseToolErrorBody(JSON.stringify(["NOT_FOUND"]))).toBeUndefined();
  });
});

describe("parseToolErrorFromResult", () => {
  it("extracts and parses content[0].text", () => {
    const result = {
      content: [{ type: "text", text: JSON.stringify({ error_code: "NOT_FOUND", message: "not found" }) }],
    };

    expect(parseToolErrorFromResult(result)).toEqual({ errorCode: "NOT_FOUND", message: "not found" });
  });

  it("returns undefined when content is empty", () => {
    expect(parseToolErrorFromResult({ content: [] })).toBeUndefined();
  });

  it("returns undefined when content[0] has no text field", () => {
    expect(parseToolErrorFromResult({ content: [{ type: "text" }] })).toBeUndefined();
  });

  it("returns undefined when content[0].text is unparseable", () => {
    expect(parseToolErrorFromResult({ content: [{ type: "text", text: "not json" }] })).toBeUndefined();
  });

  it("returns undefined when content is missing entirely, instead of throwing", () => {
    expect(parseToolErrorFromResult({} as { content: unknown[] })).toBeUndefined();
  });

  it("returns undefined when content is not an array, instead of throwing", () => {
    expect(parseToolErrorFromResult({ content: "not an array" } as unknown as { content: unknown[] })).toBeUndefined();
  });
});

describe("renderToolErrorStderr", () => {
  it("renders a message shape distinct from transport-failure phrasing (R6.2)", () => {
    const error: ParsedToolError = { errorCode: "NOT_FOUND", message: 'ref "doc:xyz" not found' };

    const rendered = renderToolErrorStderr(error);

    expect(rendered).toBe('knowhow-axi: NOT_FOUND: ref "doc:xyz" not found');
    expect(rendered).not.toMatch(/^mcp-server (request failed|rejected the request)/);
  });
});

describe("exitCodeForToolError", () => {
  it.each([
    ["NOT_FOUND", 1],
    ["AMBIGUOUS_REFERENCE", 2],
    ["INVALID_ARGUMENT", 3],
  ] as const)("maps %s to exit code %i", (errorCode, code) => {
    expect(exitCodeForToolError({ errorCode, message: "x" })).toBe(code);
  });
});

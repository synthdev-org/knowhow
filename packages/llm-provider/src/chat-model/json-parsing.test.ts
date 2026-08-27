import { describe, expect, it } from "vitest";

import { MalformedJsonError, parseJsonDefensively } from "./json-parsing.js";

describe("parseJsonDefensively", () => {
  it("parses plain JSON text", () => {
    expect(parseJsonDefensively<{ foo: string }>('{"foo":"bar"}')).toEqual({ foo: "bar" });
  });

  it("strips a ```json ... ``` markdown fence before parsing", () => {
    const text = '```json\n{"foo":"bar"}\n```';
    expect(parseJsonDefensively<{ foo: string }>(text)).toEqual({ foo: "bar" });
  });

  it("strips a bare ``` ... ``` fence with no language tag", () => {
    const text = '```\n{"foo":"bar"}\n```';
    expect(parseJsonDefensively<{ foo: string }>(text)).toEqual({ foo: "bar" });
  });

  it("tolerates surrounding whitespace", () => {
    expect(parseJsonDefensively<{ foo: string }>('  \n {"foo":"bar"} \n ')).toEqual({ foo: "bar" });
  });

  it("throws MalformedJsonError (never a bare SyntaxError) on invalid JSON", () => {
    expect(() => parseJsonDefensively("not json at all")).toThrow(MalformedJsonError);
  });

  it("carries the original raw text on the thrown error for diagnostics", () => {
    try {
      parseJsonDefensively("{not valid json");
      expect.unreachable("expected parseJsonDefensively to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(MalformedJsonError);
      expect((error as MalformedJsonError).rawText).toBe("{not valid json");
    }
  });

  it("sets the error name to MalformedJsonError so callers can pattern-match on it", () => {
    try {
      parseJsonDefensively("not json at all");
      expect.unreachable("expected parseJsonDefensively to throw");
    } catch (error) {
      expect((error as MalformedJsonError).name).toBe("MalformedJsonError");
    }
  });

  it("trims outer whitespace before checking for a fence, not just before parsing", () => {
    // Without the leading/trailing trim, the fence regex's `^`/`$` anchors
    // would never line up with the ``` markers, so this would fall through
    // to parsing the raw (still-fenced) text and throw instead of parsing.
    const text = '   \n```json\n{"foo":"bar"}\n```\n   ';
    expect(parseJsonDefensively<{ foo: string }>(text)).toEqual({ foo: "bar" });
  });

  it("strips a fence with no interior whitespace anywhere (tight ```json{...}``` form)", () => {
    // Exercises every `\s*`/`\s` in the fence regex at its zero-whitespace
    // boundary: with no whitespace at all between the markers and the JSON,
    // any widening of those quantifiers to `\S`/`\S*` swallows the JSON body
    // itself (leaving an empty or malformed capture) instead of leaving it
    // intact for the capture group.
    expect(parseJsonDefensively<{ a: number }>('```json{"a":1}```')).toEqual({ a: 1 });
  });

  it("does not treat a fence as delimiting JSON unless it starts at the very beginning of the text", () => {
    const text = 'here is some text ```json\n{"foo":"bar"}\n```';
    expect(() => parseJsonDefensively(text)).toThrow(MalformedJsonError);
  });

  it("does not treat a fence as delimiting JSON unless it ends at the very end of the text", () => {
    const text = '```json\n{"foo":"bar"}\n```\nEXTRA TRAILING TEXT';
    expect(() => parseJsonDefensively(text)).toThrow(MalformedJsonError);
  });

  it("strips a fence around pretty-printed JSON containing internal whitespace/newlines", () => {
    const text = '```json\n{\n  "foo": "bar"\n}\n```';
    expect(parseJsonDefensively<{ foo: string }>(text)).toEqual({ foo: "bar" });
  });
});

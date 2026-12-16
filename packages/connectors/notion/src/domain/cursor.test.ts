import { describe, expect, it } from "vitest";

import { decodeCursor, encodeCursor, TERMINAL_CURSOR, type WalkState } from "./cursor.js";

const root = { kind: "page", id: "root" } as const;

describe("notion cursor", () => {
  it("starts from the root task when there is no cursor", () => {
    expect(decodeCursor(null, root)).toEqual({ queue: [root], visited: [] });
  });

  it("round-trips the whole walk state through JSON", () => {
    const state: WalkState = {
      queue: [{ kind: "ds", id: "d", start: "s", since: "2026-01-01T00:00:00.000Z", count: 100, incomplete: true }],
      visited: ["a"],
    };
    expect(decodeCursor(encodeCursor(state), root)).toEqual(state);
  });

  it("restarts from the root on a terminal cursor, never returning an empty walk", () => {
    expect(decodeCursor(TERMINAL_CURSOR, root)).toEqual({ queue: [root], visited: [] });
  });

  it("rejects a cursor it did not write", () => {
    expect(() => decodeCursor("nope", root)).toThrow();
    expect(() => decodeCursor('{"queue":1}', root)).toThrow();
  });
});

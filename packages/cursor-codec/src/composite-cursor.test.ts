import { describe, expect, it } from "vitest";

import { decodeCompositeCursor, encodeCompositeCursor, MalformedCompositeCursorError } from "./composite-cursor.js";

function base64Json(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

describe("encodeCompositeCursor / decodeCompositeCursor", () => {
  it("round-trips a sortKey/id pair under the caller-chosen field name", () => {
    const cursor = encodeCompositeCursor("createdAt", "2026-01-01T00:00:00.000Z", "abc-123");
    expect(decodeCompositeCursor("createdAt", cursor)).toEqual({
      sortKey: "2026-01-01T00:00:00.000Z",
      id: "abc-123",
    });
  });

  it("encodes using the caller-supplied JSON key, not a fixed name", () => {
    const cursor = encodeCompositeCursor("detectedAt", "2026-01-01T00:00:00.000Z", "abc-123");
    const decoded: unknown = JSON.parse(Buffer.from(cursor, "base64").toString("utf8"));
    expect(decoded).toEqual({ detectedAt: "2026-01-01T00:00:00.000Z", id: "abc-123" });
  });

  it("throws MalformedCompositeCursorError when the cursor isn't valid base64/JSON", () => {
    expect(() => decodeCompositeCursor("createdAt", "not-valid-base64-json!!")).toThrow(
      MalformedCompositeCursorError,
    );
  });

  it("rejects a cursor that decodes to a non-object JSON value", () => {
    expect(() => decodeCompositeCursor("createdAt", base64Json(42))).toThrow(MalformedCompositeCursorError);
  });

  it("rejects a cursor that decodes to JSON null", () => {
    expect(() => decodeCompositeCursor("createdAt", base64Json(null))).toThrow(MalformedCompositeCursorError);
  });

  it("rejects a cursor object missing the sortKey field", () => {
    expect(() => decodeCompositeCursor("createdAt", base64Json({ id: "x" }))).toThrow(MalformedCompositeCursorError);
  });

  it("rejects a cursor object missing id", () => {
    expect(() =>
      decodeCompositeCursor("createdAt", base64Json({ createdAt: "2026-01-01T00:00:00.000Z" })),
    ).toThrow(MalformedCompositeCursorError);
  });

  it("rejects a sortKey that isn't a parseable date", () => {
    expect(() => decodeCompositeCursor("createdAt", base64Json({ createdAt: "not-a-date", id: "x" }))).toThrow(
      MalformedCompositeCursorError,
    );
  });

  it("rejects an id that fails the caller-supplied validator", () => {
    const cursor = encodeCompositeCursor("createdAt", "2026-01-01T00:00:00.000Z", "not-a-uuid");
    expect(() => decodeCompositeCursor("createdAt", cursor, (id) => /^[0-9a-f-]{36}$/i.test(id))).toThrow(
      MalformedCompositeCursorError,
    );
  });

  it("accepts an id that passes the caller-supplied validator", () => {
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    const cursor = encodeCompositeCursor("createdAt", "2026-01-01T00:00:00.000Z", uuid);
    expect(decodeCompositeCursor("createdAt", cursor, (id) => /^[0-9a-f-]{36}$/i.test(id))).toEqual({
      sortKey: "2026-01-01T00:00:00.000Z",
      id: uuid,
    });
  });
});

// Mapping-table-driven unit suite for `PayloadMapper` (spec-webhook-connector.md
// "Field mapping") — the richest test surface in this module, per this
// phase's own brief. Pure function, zero fakes (rule-testing rule 1/4).

import { describe, expect, it } from "vitest";

import { mapPayload, resolveDotPath, type MappingProblem } from "./payload-mapper.js";
import type { FieldMapping } from "./field-mapping.js";

const RECEIVED_AT = "2026-08-05T12:00:00.000Z";

const FULL_MAPPING: FieldMapping = {
  sourceId: "data.id",
  title: "data.subject",
  content: "data.body",
  sourceUrl: "data.permalink",
  assertedAt: "data.updated_at",
  eventTypePath: "event",
};

const REQUIRED_ONLY_MAPPING: FieldMapping = {
  sourceId: "data.id",
  content: "data.body",
};

function problemFields(problems: readonly MappingProblem[]): string[] {
  return problems.map((p) => p.field);
}

describe("resolveDotPath", () => {
  it("resolves a nested object key path", () => {
    expect(resolveDotPath({ data: { id: "42" } }, "data.id")).toBe("42");
  });

  it("resolves an array index segment", () => {
    expect(resolveDotPath({ data: { items: [{ body: "hello" }] } }, "data.items.0.body")).toBe("hello");
  });

  it("returns undefined when a segment key is missing", () => {
    expect(resolveDotPath({ data: {} }, "data.id")).toBeUndefined();
  });

  it("returns undefined when an array index is out of bounds", () => {
    expect(resolveDotPath({ items: [] }, "items.0")).toBeUndefined();
  });

  it("returns undefined when indexing into a scalar", () => {
    expect(resolveDotPath({ data: "not an object" }, "data.id")).toBeUndefined();
  });

  it("returns undefined when an array is indexed with a non-numeric segment", () => {
    expect(resolveDotPath({ items: [1, 2] }, "items.foo")).toBeUndefined();
  });

  it("returns undefined when a segment resolves to null mid-path", () => {
    expect(resolveDotPath({ data: null }, "data.id")).toBeUndefined();
  });

  it("returns undefined when a segment resolves to undefined mid-path", () => {
    expect(resolveDotPath({ data: undefined }, "data.id")).toBeUndefined();
  });

  it("treats a non-numeric array segment as absent even when it names a real array property", () => {
    // Proves the array branch is taken (and its digits-only regex enforced)
    // instead of falling through to plain object property access, which
    // would find the array's own `length` property.
    expect(resolveDotPath({ items: [1, 2, 3] }, "items.length")).toBeUndefined();
  });

  it("rejects an array segment with a trailing non-digit character", () => {
    expect(resolveDotPath({ items: [1, 2, 3] }, "items.1x")).toBeUndefined();
  });

  it("rejects an array segment with a leading non-digit character", () => {
    expect(resolveDotPath({ items: [1, 2, 3] }, "items.x1")).toBeUndefined();
  });

  it("returns undefined when indexing into a scalar via a property the primitive actually has", () => {
    // Proves the scalar short-circuit (not the object branch) handles
    // strings — a naive `typeof === "object"` check would find `"hello"`'s
    // own `length` property instead of short-circuiting to absent.
    expect(resolveDotPath({ data: "hello" }, "data.length")).toBeUndefined();
  });
});

describe("mapPayload — structural body checks", () => {
  // The array-body case moved to receive-webhook.test.ts — array bodies are
  // now intercepted one level up, by the batch/manifest fan-out
  // (plan-webhook-completion.md Phase 1); mapPayload itself no longer
  // special-cases them.

  it("rejects a non-object body (string)", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", "just a string", RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "body", path: "", problem: "not_object" }]);
    }
  });

  it("rejects a null body", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", null, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      // `typeof null === "object"` in JS, so this is caught by the
      // `body === null` disjunct, not the `typeof body !== "object"` one —
      // distinct from the non-object-string case above.
      expect(outcome.problems).toEqual([{ field: "body", path: "", problem: "not_object" }]);
    }
  });
});

describe("mapPayload — sourceId", () => {
  it("accepts a string sourceId", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: "abc-123", body: "hi" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.sourceId).toBe("abc-123");
    }
  });

  it("stringifies a numeric sourceId", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: 42, body: "hi" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.sourceId).toBe("42");
    }
  });

  it("rejects a missing sourceId", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { body: "hi" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "sourceId", path: "data.id", problem: "missing" }]);
    }
  });

  it("rejects a sourceId explicitly set to null (also missing)", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: null, body: "hi" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "sourceId", path: "data.id", problem: "missing" }]);
    }
  });

  it("rejects a sourceId resolving to an object", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: { nested: true }, body: "hi" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "sourceId", path: "data.id", problem: "invalid_type" }]);
    }
  });

  it("rejects a sourceId over 512 characters after coercion", () => {
    const longId = "x".repeat(513);
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: longId, body: "hi" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "sourceId", path: "data.id", problem: "too_long" }]);
    }
  });

  it("accepts a sourceId at exactly 512 characters", () => {
    const maxId = "x".repeat(512);
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: maxId, body: "hi" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
  });
});

describe("mapPayload — content", () => {
  it("rejects a missing content field", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: "1" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "content", path: "data.body", problem: "missing" }]);
    }
  });

  it("rejects a numeric content field (no implicit stringification)", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: "1", body: 42 } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "content", path: "data.body", problem: "invalid_type" }]);
    }
  });

  it("rejects an object content field", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: "1", body: { nested: true } } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "content", path: "data.body", problem: "invalid_type" }]);
    }
  });

  it("rejects an array content field", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: "1", body: ["a", "b"] } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "content", path: "data.body", problem: "invalid_type" }]);
    }
  });

  it("accepts a string content field", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: "1", body: "hello world" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.content).toBe("hello world");
    }
  });
});

describe("mapPayload — title/sourceUrl (optional string-or-number)", () => {
  it("defaults title/sourceUrl to null when unconfigured", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: "1", body: "hi" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.title).toBeNull();
      expect(outcome.event.document.sourceUrl).toBeNull();
    }
  });

  it("defaults title to null when configured but absent from the body", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1", body: "hi", permalink: "https://x", updated_at: RECEIVED_AT } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.title).toBeNull();
    }
  });

  it("defaults title to null when the body value is explicitly null", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1", body: "hi", subject: null, permalink: "https://x", updated_at: RECEIVED_AT } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.title).toBeNull();
    }
  });

  it("stringifies a numeric title", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1", body: "hi", subject: 7, permalink: "https://x", updated_at: RECEIVED_AT } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.title).toBe("7");
    }
  });

  it("rejects a title resolving to an object", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1", body: "hi", subject: {}, permalink: "https://x", updated_at: RECEIVED_AT } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "title", path: "data.subject", problem: "invalid_type" }]);
    }
  });

  it("rejects a title resolving to a boolean", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1", body: "hi", subject: true, permalink: "https://x", updated_at: RECEIVED_AT } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "title", path: "data.subject", problem: "invalid_type" }]);
    }
  });

  it("rejects a sourceUrl resolving to an array", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1", body: "hi", subject: "s", permalink: [1], updated_at: RECEIVED_AT } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "sourceUrl", path: "data.permalink", problem: "invalid_type" }]);
    }
  });

  it("stringifies a numeric sourceUrl", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1", body: "hi", subject: "s", permalink: 12345, updated_at: RECEIVED_AT } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.sourceUrl).toBe("12345");
    }
  });

  it("defaults sourceUrl to null when configured but absent from the body", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1", body: "hi", subject: "s", updated_at: RECEIVED_AT } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.sourceUrl).toBeNull();
    }
  });
});

describe("mapPayload — assertedAt", () => {
  it("defaults to receivedAt when unconfigured", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: "1", body: "hi" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.assertedAt).toBe(RECEIVED_AT);
    }
  });

  it("defaults to receivedAt when configured but absent from the body", () => {
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.assertedAt).toBe(RECEIVED_AT);
    }
  });

  it("parses a configured, present ISO-8601 timestamp", () => {
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi", updated_at: "2024-01-15T10:30:00Z" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.assertedAt).toBe("2024-01-15T10:30:00.000Z");
    }
  });

  it("rejects a present-but-garbage assertedAt string", () => {
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi", updated_at: "not a date" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "assertedAt", path: "data.updated_at", problem: "invalid_date" }]);
    }
  });

  it("rejects a non-string assertedAt value", () => {
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi", updated_at: 12345 } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "assertedAt", path: "data.updated_at", problem: "invalid_date" }]);
    }
  });

  it("rejects an object assertedAt value", () => {
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi", updated_at: { nested: true } } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "assertedAt", path: "data.updated_at", problem: "invalid_date" }]);
    }
  });

  it("rejects a syntactically ISO-8601-shaped but semantically invalid date", () => {
    // Regex-shaped (digit counts all line up) but out-of-range components,
    // so it passes ISO_8601_REGEX but fails Date.parse -> NaN.
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi", updated_at: "2024-13-45T99:99:99Z" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "assertedAt", path: "data.updated_at", problem: "invalid_date" }]);
    }
  });

  it("accepts a date-only assertedAt value", () => {
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi", updated_at: "2024-01-15" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
  });

  it("accepts an assertedAt value with a date and time but no timezone suffix", () => {
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi", updated_at: "2024-01-15T10:30:00" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
  });

  it("accepts an assertedAt value with a numeric timezone offset", () => {
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi", updated_at: "2024-01-15T10:30:00+05:00" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.assertedAt).toBe("2024-01-15T05:30:00.000Z");
    }
  });

  it("accepts an assertedAt value with fractional seconds and a numeric timezone offset", () => {
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi", updated_at: "2024-01-15T10:30:00.123+05:00" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.assertedAt).toBe("2024-01-15T05:30:00.123Z");
    }
  });

  it("rejects an assertedAt value with a malformed (1-digit-hour) timezone offset", () => {
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi", updated_at: "2024-01-15T10:30:00+5:00" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "assertedAt", path: "data.updated_at", problem: "invalid_date" }]);
    }
  });

  it("rejects an assertedAt value with a non-digit timezone offset", () => {
    const mapping: FieldMapping = { ...REQUIRED_ONLY_MAPPING, assertedAt: "data.updated_at" };
    const outcome = mapPayload(mapping, "markdown", { data: { id: "1", body: "hi", updated_at: "2024-01-15T10:30:00+ab:00" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.problems).toEqual([{ field: "assertedAt", path: "data.updated_at", problem: "invalid_date" }]);
    }
  });
});

describe("mapPayload — eventTypePath / delete", () => {
  it("defaults to upsert when unconfigured", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: "1", body: "hi" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.event.type).toBe("upsert");
    }
  });

  it("defaults to upsert when the configured path is absent", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1", body: "hi", subject: "s", permalink: "u", updated_at: RECEIVED_AT } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.event.type).toBe("upsert");
    }
  });

  it("defaults to upsert for an unrecognized eventType value", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1", body: "hi", subject: "s", permalink: "u", updated_at: RECEIVED_AT }, event: "archive" }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.event.type).toBe("upsert");
    }
  });

  it("produces a delete event when eventTypePath resolves to 'delete'", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1" }, event: "delete" }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.event).toEqual({ type: "delete", sourceId: "1" });
    }
  });

  it("waives the content requirement for a delete event", () => {
    // No `data.body` at all — would 422 on upsert, but content is irrelevant
    // to a delete envelope.
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { id: "1", subject: "ignored" }, event: "delete" }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
  });

  it("still requires a resolvable sourceId for a delete event", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: {}, event: "delete" }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(problemFields(outcome.problems)).toEqual(["sourceId"]);
    }
  });
});

describe("mapPayload — multiple simultaneous problems", () => {
  it("reports every offending field in one 422, not just the first", () => {
    const outcome = mapPayload(FULL_MAPPING, "markdown", { data: { updated_at: "garbage" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(problemFields(outcome.problems)).toEqual(expect.arrayContaining(["sourceId", "content", "assertedAt"]));
      expect(outcome.problems.length).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("mapPayload — unmapped fields are ignored", () => {
  it("ignores body fields not reached by any configured mapping", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "markdown", { data: { id: "1", body: "hi", secret: "should-not-appear" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.metadata).toEqual({});
      expect(JSON.stringify(outcome.event.document)).not.toContain("should-not-appear");
    }
  });
});

describe("mapPayload — format passthrough", () => {
  it("carries the container's configured format onto the produced document", () => {
    const outcome = mapPayload(REQUIRED_ONLY_MAPPING, "html", { data: { id: "1", body: "<p>hi</p>" } }, RECEIVED_AT);
    expect(outcome.ok).toBe(true);
    if (outcome.ok && outcome.event.type === "upsert") {
      expect(outcome.event.document.format).toBe("html");
    }
  });
});

describe("mapPayload determinism (WS7 skip-unchanged)", () => {
  it("maps the same body twice to deep-equal title/sourceUrl/metadata", () => {
    const body = { event: "created", data: { id: "1", subject: "S", body: "hi", permalink: "https://x", updated_at: RECEIVED_AT } };
    const a = mapPayload(FULL_MAPPING, "markdown", body, RECEIVED_AT);
    const b = mapPayload(FULL_MAPPING, "markdown", structuredClone(body), RECEIVED_AT);

    expect(a.ok && b.ok && a.event.type === "upsert" && b.event.type === "upsert").toBe(true);
    if (a.ok && b.ok && a.event.type === "upsert" && b.event.type === "upsert") {
      const pick = (d: typeof a.event.document) => ({ title: d.title, sourceUrl: d.sourceUrl, metadata: d.metadata });
      expect(pick(a.event.document)).toEqual(pick(b.event.document));
    }
  });
});

// Unit tests for the vector-carrying cursor codec (spec-search.md
// "Pagination"; docs/plans/plan-phase-4.md "D. Cursor pagination").

import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";
import {
  assertQueryConsistent,
  assertRerankScaleConsistent,
  assertRerankWindowConsistent,
  computeFilterHash,
  computeQueryHash,
  CURSOR_VECTOR_DIMENSIONS,
  decodeCursor,
  decodeCursorForContext,
  encodeCursor,
  InvalidCursorError,
} from "./cursor.js";
import type { HardFilterContext } from "./query-context.js";
import type { CursorAfter } from "./cursor.js";

function fakeVector(seed: number): number[] {
  return Array.from({ length: CURSOR_VECTOR_DIMENSIONS }, (_, i) => Math.sin(seed + i) * 0.5);
}

// Runs `fn`, returns the thrown error, and fails the test if it doesn't
// throw. Used instead of `toThrow(someString)` (a substring match) so tests
// can assert the FULL, EXACT error message text.
function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected function to throw, but it did not");
}

// Mirrors cursor.ts's internal wire format (documented in this file's header
// comment: 8-byte checksum + 4-byte BE meta-length + meta JSON + packed
// vector) so tests can drive decodeCursor's malformed-input branches with
// byte-exact fixtures, entirely through the public decodeCursor API - never
// by reaching into cursor.ts's unexported helpers.
function checksumOf(payload: Buffer): Buffer {
  return createHash("sha256").update(payload).digest().subarray(0, 8);
}

function buildRawCursor(metaBytes: Buffer, vectorBytes: Buffer, metaLengthOverride?: number): string {
  const metaLengthBuffer = Buffer.alloc(4);
  metaLengthBuffer.writeUInt32BE(metaLengthOverride ?? metaBytes.length, 0);
  const payload = Buffer.concat([metaLengthBuffer, metaBytes, vectorBytes]);
  const combined = Buffer.concat([checksumOf(payload), payload]);
  return combined.toString("base64");
}

const BASE_CONTEXT: HardFilterContext = {
  tenantId: "tenant-1",
  accessLevel: "internal",
  asOf: "2026-07-24T00:00:00Z",
  includeSuperseded: false,
  includeExpired: false,
  includePastExpired: false,
};

const AFTER: CursorAfter = { score: 0.87654321, ref: { type: "chunk", id: "chunk-abc-123" } };

describe("cursor codec", () => {
  it("roundtrips: encode then decode recovers the exact vector and after", () => {
    const vector = fakeVector(1);
    const filterHash = computeFilterHash(BASE_CONTEXT);
    const cursor = encodeCursor(vector, filterHash, AFTER);

    const decoded = decodeCursor(cursor);

    expect(decoded.filterHash).toBe(filterHash);
    expect(decoded.after).toEqual(AFTER);
    expect(decoded.vector).toHaveLength(CURSOR_VECTOR_DIMENSIONS);
    // float32 packing loses some float64 precision - compare within a tight tolerance.
    for (let i = 0; i < CURSOR_VECTOR_DIMENSIONS; i++) {
      expect(decoded.vector[i]).toBeCloseTo(vector[i], 6);
    }
  });

  it("rejects a vector of the wrong dimensionality rather than silently truncating", () => {
    const filterHash = computeFilterHash(BASE_CONTEXT);
    const error = captureError(() => encodeCursor(fakeVector(1).slice(0, 10), filterHash, AFTER));
    expect(error).toBeInstanceOf(InvalidCursorError);
    expect(error.message).toBe("invalid or tampered cursor: vector must be exactly 384 dimensions, got 10");
  });

  it("InvalidCursorError formats its message as 'invalid or tampered cursor: <reason>' and sets its name", () => {
    const error = new InvalidCursorError("boom");
    expect(error.message).toBe("invalid or tampered cursor: boom");
    expect(error.name).toBe("InvalidCursorError");
  });

  describe("tampering", () => {
    const filterHash = computeFilterHash(BASE_CONTEXT);
    const validCursor = encodeCursor(fakeVector(2), filterHash, AFTER);

    it("rejects a cursor with a single flipped character, never throwing an unrelated/uncaught error", () => {
      const chars = validCursor.split("");
      // Flip a character somewhere in the middle of the string to a
      // different valid base64 character.
      const idx = Math.floor(chars.length / 2);
      chars[idx] = chars[idx] === "A" ? "B" : "A";
      const tampered = chars.join("");

      const error = captureError(() => decodeCursor(tampered));
      expect(error).toBeInstanceOf(InvalidCursorError);
      expect(error.message).toBe("invalid or tampered cursor: checksum mismatch");
    });

    it("rejects truncated garbage without crashing", () => {
      expect(() => decodeCursor("not-a-real-cursor")).toThrow(InvalidCursorError);
      expect(() => decodeCursor("")).toThrow(InvalidCursorError);
    });

    it("rejects structurally-plausible-but-wrong base64 (e.g. a cursor minted for a different vector length)", () => {
      // A base64 string that decodes to *some* bytes but not our shape.
      const arbitrary = Buffer.from("just some unrelated bytes, not a cursor at all").toString("base64");
      expect(() => decodeCursor(arbitrary)).toThrow(InvalidCursorError);
    });
  });

  describe("filterHash context validation", () => {
    const filterHash = computeFilterHash(BASE_CONTEXT);
    const cursor = encodeCursor(fakeVector(3), filterHash, AFTER);

    it("accepts when replayed with the identical hard-filter context", () => {
      expect(() => decodeCursorForContext(cursor, BASE_CONTEXT)).not.toThrow();
    });

    it.each([
      ["accessLevel", { ...BASE_CONTEXT, accessLevel: "confidential" as const }],
      ["asOf", { ...BASE_CONTEXT, asOf: "2026-08-01T00:00:00Z" }],
      ["includeSuperseded", { ...BASE_CONTEXT, includeSuperseded: true }],
      ["includeExpired", { ...BASE_CONTEXT, includeExpired: true }],
      ["tenantId", { ...BASE_CONTEXT, tenantId: "tenant-2" }],
    ])("rejects when %s differs from the minting context", (_field, changedContext) => {
      expect(() => decodeCursorForContext(cursor, changedContext)).toThrow(InvalidCursorError);
    });

    // `includePastExpired` is deliberately EXCLUDED from this it.each — per
    // decodeCursorForContext's own contract (Decision D3, Assumption A8.4)
    // it is never supplied by the caller at all (the param type omits it);
    // it always comes from the cursor's own payload, exercised by the
    // dedicated "includePastExpired (Decision D3)" describe block below.

    it("a tenantId change is caught even though it is defense-in-depth (already server-injected)", () => {
      expect(() => decodeCursorForContext(cursor, { ...BASE_CONTEXT, tenantId: "someone-elses-tenant" })).toThrow(
        InvalidCursorError,
      );
    });

    it("reports the exact reason for a context mismatch", () => {
      const error = captureError(() =>
        decodeCursorForContext(cursor, { ...BASE_CONTEXT, tenantId: "someone-elses-tenant" }),
      );
      expect(error.message).toBe(
        "invalid or tampered cursor: filterHash mismatch: cursor was minted under a different tenant/access_level/as_of/include_*/source types context",
      );
    });
  });

  describe("includePastExpired (Decision D3, Assumption A8.4)", () => {
    it("computeFilterHash produces the SAME hash whether includePastExpired is false or omitted (omit-when-false)", () => {
      const withFalse = computeFilterHash({ ...BASE_CONTEXT, includePastExpired: false });
      expect(withFalse).toBe(computeFilterHash(BASE_CONTEXT));
    });

    it("computeFilterHash produces a DIFFERENT hash when includePastExpired is true", () => {
      const withTrue = computeFilterHash({ ...BASE_CONTEXT, includePastExpired: true });
      expect(withTrue).not.toBe(computeFilterHash(BASE_CONTEXT));
    });

    it("encodeCursor + decodeCursor roundtrips includePastExpired: true", () => {
      const filterHash = computeFilterHash({ ...BASE_CONTEXT, includePastExpired: true });
      const cursor = encodeCursor(fakeVector(5), filterHash, AFTER, { includePastExpired: true });

      expect(decodeCursor(cursor).includePastExpired).toBe(true);
    });

    it("encodeCursor omits includePastExpired from the payload when false — the SAME cursor bytes as calling without the 4th arg at all", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const withExplicitFalse = encodeCursor(fakeVector(6), filterHash, AFTER, { includePastExpired: false });
      const withoutArg = encodeCursor(fakeVector(6), filterHash, AFTER);

      expect(withExplicitFalse).toBe(withoutArg);
      expect(decodeCursor(withoutArg).includePastExpired).toBe(false);
    });

    it("absent-field compatibility: a pre-2026-08-09-shaped cursor (minted with the 3-arg encodeCursor) decodes includePastExpired as false, never throws", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const preDeployCursor = encodeCursor(fakeVector(7), filterHash, AFTER); // old call shape, no 4th arg

      const decoded = decodeCursor(preDeployCursor);
      expect(decoded.includePastExpired).toBe(false);
      expect(() => decodeCursorForContext(preDeployCursor, BASE_CONTEXT)).not.toThrow();
    });

    it("decodeCursorForContext derives includePastExpired from the cursor payload, not from the caller's context argument (which cannot even supply it)", () => {
      const filterHash = computeFilterHash({ ...BASE_CONTEXT, includePastExpired: true });
      const cursor = encodeCursor(fakeVector(8), filterHash, AFTER, { includePastExpired: true });

      // The context argument's type omits includePastExpired entirely — the
      // only way this call can succeed is if the function reads the widening
      // off the cursor's own decoded payload.
      const decoded = decodeCursorForContext(cursor, BASE_CONTEXT);
      expect(decoded.includePastExpired).toBe(true);
    });

    it("rejects a cursor whose includePastExpired payload was tampered to true when the caller's other context implies it was minted false", () => {
      // Mint under includePastExpired: false, then hand-craft a cursor whose
      // payload claims true but whose filterHash still reflects false — the
      // tamper the checksum alone can't catch (checksum protects payload
      // integrity, not payload TRUTHFULNESS relative to the hash inside it).
      const filterHash = computeFilterHash(BASE_CONTEXT); // hashed as false
      const tamperedCursor = encodeCursor(fakeVector(9), filterHash, AFTER, { includePastExpired: true }); // payload says true

      expect(() => decodeCursorForContext(tamperedCursor, BASE_CONTEXT)).toThrow(InvalidCursorError);
    });
  });

  describe("components (Decision D3, Assumption A8) — ranking-only, cursor-carried, never hashed", () => {
    it("encodeCursor + decodeCursor roundtrips components", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const cursor = encodeCursor(fakeVector(10), filterHash, AFTER, { includePastExpired: false, components: ["billing"] });

      expect(decodeCursor(cursor).components).toEqual(["billing"]);
    });

    it("omits components from the payload when the array is empty — the SAME cursor bytes as calling without the 5th arg at all", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const withEmptyArray = encodeCursor(fakeVector(11), filterHash, AFTER, { includePastExpired: false, components: [] });
      const withoutArg = encodeCursor(fakeVector(11), filterHash, AFTER, { includePastExpired: false });

      expect(withEmptyArray).toBe(withoutArg);
      expect(decodeCursor(withoutArg).components).toBeUndefined();
    });

    it("absent-field compatibility: a pre-this-field cursor decodes components as undefined, never throws", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const preDeployCursor = encodeCursor(fakeVector(12), filterHash, AFTER); // old call shape, no 5th arg

      expect(decodeCursor(preDeployCursor).components).toBeUndefined();
    });

    it("computeFilterHash ignores components entirely — a request differing only in components still accepts the cursor", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const cursor = encodeCursor(fakeVector(13), filterHash, AFTER, { includePastExpired: false, components: ["billing"] });

      expect(() => decodeCursorForContext(cursor, BASE_CONTEXT)).not.toThrow();
    });

    it("a tampered non-array/non-string-entry components payload decodes to undefined, never throws", () => {
      // Same defensive posture as includePastExpired's tamper-tolerant
      // decode: a checksummed-but-unauthenticated field degrades to
      // "nothing carried" rather than a new failure mode.
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const cursor = encodeCursor(fakeVector(14), filterHash, AFTER, { includePastExpired: false, components: ["billing"] });
      const combined = Buffer.from(cursor, "base64");
      const metaLength = combined.readUInt32BE(8);
      const metaStart = 8 + 4;
      const meta = JSON.parse(combined.subarray(metaStart, metaStart + metaLength).toString("utf8"));
      meta.components = [123]; // non-string entry
      const rebuiltMeta = Buffer.from(JSON.stringify(meta), "utf8");
      const rebuiltMetaLength = Buffer.alloc(4);
      rebuiltMetaLength.writeUInt32BE(rebuiltMeta.length, 0);
      const vectorBuffer = combined.subarray(metaStart + metaLength);
      const payload = Buffer.concat([rebuiltMetaLength, rebuiltMeta, vectorBuffer]);
      const checksum = createHash("sha256").update(payload).digest().subarray(0, 8);
      const tampered = Buffer.concat([checksum, payload]).toString("base64");

      expect(decodeCursor(tampered).components).toBeUndefined();
    });
  });

  describe("rerankApplied (docs/plans/plan-cross-encoder-reranking.md Phase 3/4) — ranking-only, cursor-carried, never hashed", () => {
    it("encodeCursor + decodeCursor roundtrips rerankApplied: true", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const cursor = encodeCursor(fakeVector(15), filterHash, AFTER, { includePastExpired: false, rerankApplied: true });

      expect(decodeCursor(cursor).rerankApplied).toBe(true);
    });

    it("omits rerankApplied from the payload when false — the SAME cursor bytes as calling without the 7th arg at all", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const withExplicitFalse = encodeCursor(fakeVector(16), filterHash, AFTER, {
        includePastExpired: false,
        rerankApplied: false,
      });
      const withoutArg = encodeCursor(fakeVector(16), filterHash, AFTER);

      expect(withExplicitFalse).toBe(withoutArg);
      expect(decodeCursor(withoutArg).rerankApplied).toBe(false);
    });

    it("absent-field compatibility: a pre-this-field cursor decodes rerankApplied as false, never throws", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const preDeployCursor = encodeCursor(fakeVector(17), filterHash, AFTER); // old call shape, no 7th arg

      expect(decodeCursor(preDeployCursor).rerankApplied).toBe(false);
    });

    it("computeFilterHash ignores rerankApplied entirely — a request differing only in rerank outcome still accepts the cursor", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const cursor = encodeCursor(fakeVector(18), filterHash, AFTER, { includePastExpired: false, rerankApplied: true });

      expect(() => decodeCursorForContext(cursor, BASE_CONTEXT)).not.toThrow();
    });
  });

  describe("rerankTopN (code-review finding, fixed 2026-08-13) — only meaningful alongside rerankApplied: true", () => {
    it("encodeCursor + decodeCursor roundtrips rerankTopN alongside rerankApplied: true", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const cursor = encodeCursor(fakeVector(19), filterHash, AFTER, {
        includePastExpired: false,
        rerankApplied: true,
        rerankTopN: 50,
      });

      expect(decodeCursor(cursor).rerankTopN).toBe(50);
    });

    it("omits rerankTopN from the payload when rerankApplied is false, even if passed", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const withIgnoredTopN = encodeCursor(fakeVector(20), filterHash, AFTER, {
        includePastExpired: false,
        rerankApplied: false,
        rerankTopN: 50,
      });
      const withoutEither = encodeCursor(fakeVector(20), filterHash, AFTER, { includePastExpired: false });

      expect(withIgnoredTopN).toBe(withoutEither);
      expect(decodeCursor(withIgnoredTopN).rerankTopN).toBeUndefined();
    });

    it("absent-field compatibility: a pre-this-field cursor (rerankApplied: true, no rerankTopN) decodes rerankTopN as undefined, never throws", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const preDeployCursor = encodeCursor(fakeVector(21), filterHash, AFTER, {
        includePastExpired: false,
        rerankApplied: true,
      });

      expect(decodeCursor(preDeployCursor).rerankTopN).toBeUndefined();
    });

    it("a tampered/malformed rerankTopN (non-integer, non-positive, wrong type) falls back to undefined rather than throwing", () => {
      // Same defensive posture as components' tamper-tolerant decode above: a
      // checksummed-but-unauthenticated field degrades to "nothing carried"
      // rather than a new failure mode.
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const cursor = encodeCursor(fakeVector(22), filterHash, AFTER, {
        includePastExpired: false,
        rerankApplied: true,
        rerankTopN: 50,
      });
      const combined = Buffer.from(cursor, "base64");
      const metaLength = combined.readUInt32BE(8);
      const metaStart = 8 + 4;
      const meta = JSON.parse(combined.subarray(metaStart, metaStart + metaLength).toString("utf8"));
      meta.rerankTopN = 0; // non-positive
      const rebuiltMeta = Buffer.from(JSON.stringify(meta), "utf8");
      const rebuiltMetaLength = Buffer.alloc(4);
      rebuiltMetaLength.writeUInt32BE(rebuiltMeta.length, 0);
      const vectorBuffer = combined.subarray(metaStart + metaLength);
      const payload = Buffer.concat([rebuiltMetaLength, rebuiltMeta, vectorBuffer]);
      const checksum = createHash("sha256").update(payload).digest().subarray(0, 8);
      const tampered = Buffer.concat([checksum, payload]).toString("base64");

      expect(decodeCursor(tampered).rerankTopN).toBeUndefined();
    });
  });

  describe("assertRerankWindowConsistent (code-review finding, fixed 2026-08-13)", () => {
    it("does not throw when the cursor carried no window size at all (undefined)", () => {
      expect(() => assertRerankWindowConsistent(undefined, 50)).not.toThrow();
    });

    it("does not throw when the cursor's minted window matches this page's actual window", () => {
      expect(() => assertRerankWindowConsistent(50, 50)).not.toThrow();
    });

    it("throws InvalidCursorError when this page's window diverges from the cursor's minted window", () => {
      const error = captureError(() => assertRerankWindowConsistent(50, 20));

      expect(error).toBeInstanceOf(InvalidCursorError);
      expect(error.message).toBe(
        "invalid or tampered cursor: rerank window mismatch: cursor was minted with a rerankTopN of 50, but this page's rerankTopN is 20 — continuing would compare scores from two different blended scales",
      );
    });
  });

  describe("queryHash (code-review finding: reranker is query-conditioned, cursor must pin the query too)", () => {
    it("encodeCursor + decodeCursor roundtrips queryHash", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const cursor = encodeCursor(fakeVector(30), filterHash, AFTER, { queryHash: computeQueryHash("original wording") });

      expect(decodeCursor(cursor).queryHash).toBe(computeQueryHash("original wording"));
    });

    it("absent-field compatibility: a pre-this-field cursor decodes queryHash as undefined, never throws", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const preDeployCursor = encodeCursor(fakeVector(31), filterHash, AFTER); // old call shape, no queryHash

      expect(decodeCursor(preDeployCursor).queryHash).toBeUndefined();
    });

    it("computeFilterHash ignores queryHash entirely — a request differing only in query text still accepts the cursor at the filterHash stage (assertQueryConsistent is the one that must reject it)", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const cursor = encodeCursor(fakeVector(32), filterHash, AFTER, { queryHash: computeQueryHash("original wording") });

      expect(() => decodeCursorForContext(cursor, BASE_CONTEXT)).not.toThrow();
    });

    it("computeQueryHash is deterministic and distinguishes different query strings", () => {
      expect(computeQueryHash("same query")).toBe(computeQueryHash("same query"));
      expect(computeQueryHash("original wording")).not.toBe(computeQueryHash("original wording, rephrased"));
    });
  });

  describe("assertQueryConsistent", () => {
    it("does not throw when the cursor carried no query hash at all (undefined)", () => {
      expect(() => assertQueryConsistent(undefined, computeQueryHash("anything"))).not.toThrow();
    });

    it("does not throw when the cursor's minted query hash matches this page's actual query hash", () => {
      const hash = computeQueryHash("original wording");
      expect(() => assertQueryConsistent(hash, hash)).not.toThrow();
    });

    it("throws InvalidCursorError when this page's query diverges from the cursor's minted query — the exact bug this guards: a rephrased continuation query would otherwise silently re-score candidates and duplicate/skip results", () => {
      const mintHash = computeQueryHash("original wording");
      const continuationHash = computeQueryHash("original wording, rephrased");

      const error = captureError(() => assertQueryConsistent(mintHash, continuationHash));

      expect(error).toBeInstanceOf(InvalidCursorError);
      expect(error.message).toBe(
        "invalid or tampered cursor: query mismatch: cursor was minted for a different query text — continuing would silently re-score candidates against a different query, duplicating or skipping results",
      );
    });
  });

  describe("assertRerankScaleConsistent", () => {
    it("does not throw when the cursor carried no rerank outcome at all (undefined)", () => {
      expect(() => assertRerankScaleConsistent(undefined, true)).not.toThrow();
      expect(() => assertRerankScaleConsistent(undefined, false)).not.toThrow();
    });

    it("does not throw when the cursor's minted outcome matches this page's actual outcome", () => {
      expect(() => assertRerankScaleConsistent(true, true)).not.toThrow();
      expect(() => assertRerankScaleConsistent(false, false)).not.toThrow();
    });

    it("throws InvalidCursorError when this page's outcome diverges from the cursor's minted outcome", () => {
      const error = captureError(() => assertRerankScaleConsistent(true, false));

      expect(error).toBeInstanceOf(InvalidCursorError);
      expect(error.message).toBe(
        "invalid or tampered cursor: rerank outcome mismatch: cursor was minted while reranking was applied, but this page's reranking did not apply — continuing would compare scores from two different scales",
      );
    });

    it("throws the same way in the opposite direction", () => {
      expect(() => assertRerankScaleConsistent(false, true)).toThrow(InvalidCursorError);
    });
  });

  describe("non-hard-filter fields are excluded from the hash (proves correct exclusion)", () => {
    it("computeFilterHash ignores fields that aren't part of HardFilterContext even if present on the input object", () => {
      // scopes/environment/region are NOT part of HardFilterContext's type at
      // all - the only way they could leak into the hash is if
      // computeFilterHash read them off an object that happened to carry
      // extra properties. Prove it doesn't.
      const withExtras = {
        ...BASE_CONTEXT,
        scopes: ["project:go"],
        environment: "production",
        region: "uk",
      } as HardFilterContext & { scopes: string[]; environment: string; region: string };

      expect(computeFilterHash(withExtras)).toBe(computeFilterHash(BASE_CONTEXT));
    });

    it("a cursor is accepted when the request differs only in scopes/environment/region", () => {
      const filterHash = computeFilterHash(BASE_CONTEXT);
      const cursor = encodeCursor(fakeVector(4), filterHash, AFTER);

      // Same five hard-filter fields, but conceptually a "different" request
      // in every ranking-signal dimension - must still be accepted.
      const differentRankingSignalsSameHardFilters: HardFilterContext = { ...BASE_CONTEXT };
      expect(() => decodeCursorForContext(cursor, differentRankingSignalsSameHardFilters)).not.toThrow();
    });
  });

  describe("low-level malformed cursor bytes (exercised via hand-built wire-format fixtures)", () => {
    const validMeta = () => ({ v: 1, filterHash: "somehash", after: AFTER });

    it("rejects a cursor shorter than the minimum checksum+length-prefix size with an exact message", () => {
      const tooShort = Buffer.alloc(11).toString("base64");
      const error = captureError(() => decodeCursor(tooShort));
      expect(error.message).toBe("invalid or tampered cursor: cursor too short");
    });

    it("treats the minimum 12-byte length as not-too-short, failing checksum validation instead", () => {
      const exactlyMinimum = Buffer.alloc(12).toString("base64");
      const error = captureError(() => decodeCursor(exactlyMinimum));
      // If it were still (incorrectly) treated as "too short" this would be
      // "cursor too short" instead - proves the boundary is inclusive of 12.
      expect(error.message).toBe("invalid or tampered cursor: checksum mismatch");
    });

    it("accepts a metadata length that exactly consumes the remaining payload bytes", () => {
      const metaBytes = Buffer.from(JSON.stringify(validMeta()), "utf8");
      const cursor = buildRawCursor(metaBytes, Buffer.alloc(0));
      const error = captureError(() => decodeCursor(cursor));
      // Must fail downstream at vector-length validation, NOT at the
      // metadata-length check - proves metaEnd === payload.length is legal.
      expect(error.message).toBe("invalid or tampered cursor: packed vector must be exactly 1536 bytes, got 0");
    });

    it("rejects a metadata length that overflows the actual cursor size", () => {
      const metaBytes = Buffer.from(JSON.stringify(validMeta()), "utf8");
      const cursor = buildRawCursor(metaBytes, Buffer.alloc(0), metaBytes.length + 1);
      const error = captureError(() => decodeCursor(cursor));
      expect(error.message).toBe("invalid or tampered cursor: metadata length exceeds cursor size");
    });

    it("rejects metadata that parses to null", () => {
      const cursor = buildRawCursor(Buffer.from("null", "utf8"), Buffer.alloc(0));
      const error = captureError(() => decodeCursor(cursor));
      expect(error.message).toBe("invalid or tampered cursor: metadata missing required fields");
    });

    it("rejects metadata with a version other than 1, even though every other field is well-formed", () => {
      const metaBytes = Buffer.from(JSON.stringify({ ...validMeta(), v: 2 }), "utf8");
      const cursor = buildRawCursor(metaBytes, Buffer.alloc(0));
      const error = captureError(() => decodeCursor(cursor));
      expect(error.message).toBe("invalid or tampered cursor: metadata missing required fields");
    });

    it("rejects metadata whose filterHash isn't a string, even though every other field is well-formed", () => {
      const metaBytes = Buffer.from(JSON.stringify({ ...validMeta(), filterHash: 12345 }), "utf8");
      const cursor = buildRawCursor(metaBytes, Buffer.alloc(0));
      const error = captureError(() => decodeCursor(cursor));
      expect(error.message).toBe("invalid or tampered cursor: metadata missing required fields");
    });

    it("rejects a packed vector whose byte length doesn't match the expected dimensions", () => {
      const metaBytes = Buffer.from(JSON.stringify(validMeta()), "utf8");
      const wrongLengthVector = Buffer.alloc(100);
      const cursor = buildRawCursor(metaBytes, wrongLengthVector);
      const error = captureError(() => decodeCursor(cursor));
      expect(error.message).toBe("invalid or tampered cursor: packed vector must be exactly 1536 bytes, got 100");
    });

    it("wraps a non-InvalidCursorError failure (e.g. malformed JSON) as an InvalidCursorError, never letting it escape raw", () => {
      const metaBytes = Buffer.from("{not valid json", "utf8");
      const cursor = buildRawCursor(metaBytes, Buffer.alloc(0));
      const error = captureError(() => decodeCursor(cursor));
      expect(error).toBeInstanceOf(InvalidCursorError);
      expect(error.message.startsWith("invalid or tampered cursor: ")).toBe(true);
    });

    describe("after validation", () => {
      it("rejects an after.score that isn't a number, even when after.ref is well-formed", () => {
        const metaBytes = Buffer.from(
          JSON.stringify({ ...validMeta(), after: { score: "not-a-number", ref: { type: "chunk", id: "x" } } }),
          "utf8",
        );
        const cursor = buildRawCursor(metaBytes, Buffer.alloc(0));
        const error = captureError(() => decodeCursor(cursor));
        expect(error.message).toBe("invalid or tampered cursor: after.score missing or not a number");
      });

      it("rejects an after value that isn't a plain object at all", () => {
        const metaBytes = Buffer.from(JSON.stringify({ ...validMeta(), after: "not-an-object" }), "utf8");
        const cursor = buildRawCursor(metaBytes, Buffer.alloc(0));
        const error = captureError(() => decodeCursor(cursor));
        expect(error.message).toBe("invalid or tampered cursor: after.score missing or not a number");
      });

      it("rejects an after.ref that isn't a plain object, even when after.score is a number", () => {
        const metaBytes = Buffer.from(
          JSON.stringify({ ...validMeta(), after: { score: 1, ref: "not-an-object" } }),
          "utf8",
        );
        const cursor = buildRawCursor(metaBytes, Buffer.alloc(0));
        const error = captureError(() => decodeCursor(cursor));
        expect(error.message).toBe("invalid or tampered cursor: after.ref missing or malformed");
      });

      it("rejects an after.ref.type that isn't a string, even when ref.id is well-formed", () => {
        const metaBytes = Buffer.from(
          JSON.stringify({ ...validMeta(), after: { score: 1, ref: { type: 5, id: "chunk-1" } } }),
          "utf8",
        );
        const cursor = buildRawCursor(metaBytes, Buffer.alloc(0));
        const error = captureError(() => decodeCursor(cursor));
        expect(error.message).toBe("invalid or tampered cursor: after.ref missing or malformed");
      });

      it("rejects an after.ref.id that isn't a string, even when ref.type is well-formed", () => {
        const metaBytes = Buffer.from(
          JSON.stringify({ ...validMeta(), after: { score: 1, ref: { type: "chunk", id: 5 } } }),
          "utf8",
        );
        const cursor = buildRawCursor(metaBytes, Buffer.alloc(0));
        const error = captureError(() => decodeCursor(cursor));
        expect(error.message).toBe("invalid or tampered cursor: after.ref missing or malformed");
      });
    });
  });
});

// docs/plans/plan-workstream-4.md A12 — the effective candidate source-type
// set folds into filterHash only when it differs from the default.
describe("forged non-finite vector components", () => {
  function forgeVector(value: number): string {
    const meta = Buffer.from(JSON.stringify({ v: 1, filterHash: "hash", after: AFTER }), "utf8");
    const vec = Buffer.alloc(CURSOR_VECTOR_DIMENSIONS * 4);
    vec.writeFloatLE(value, 7 * 4);
    return buildRawCursor(meta, vec);
  }

  it.each([[NaN], [Infinity], [-Infinity]])("rejects %s with a valid checksum as malformed", (value) => {
    const error = captureError(() => decodeCursor(forgeVector(value)));
    expect(error).toBeInstanceOf(InvalidCursorError);
    expect((error as InvalidCursorError).rejection).toBe("malformed");
  });

  it("accepts the same forged shape with a finite component", () => {
    expect(decodeCursor(forgeVector(0.5)).vector[7]).toBe(0.5);
  });
});

describe("filterHash — sourceTypes (plan-workstream-4.md A12)", () => {
  const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

  it("hashes a context without sourceTypes byte-identically to the pre-A12 golden serialization", () => {
    expect(computeFilterHash(BASE_CONTEXT)).toBe(
      sha({
        accessLevel: "internal",
        asOf: "2026-07-24T00:00:00Z",
        includeExpired: false,
        includeSuperseded: false,
        tenantId: "tenant-1",
      }),
    );
  });

  it("appends sourceTypes after includePastExpired, sorted", () => {
    expect(computeFilterHash({ ...BASE_CONTEXT, includePastExpired: true, sourceTypes: ["summary", "chunk"] })).toBe(
      sha({
        accessLevel: "internal",
        asOf: "2026-07-24T00:00:00Z",
        includeExpired: false,
        includeSuperseded: false,
        tenantId: "tenant-1",
        includePastExpired: true,
        sourceTypes: ["chunk", "summary"],
      }),
    );
  });

  it("is order- and duplicate-insensitive", () => {
    const a = computeFilterHash({ ...BASE_CONTEXT, sourceTypes: ["chunk", "summary"] });
    const b = computeFilterHash({ ...BASE_CONTEXT, sourceTypes: ["summary", "chunk", "summary"] });
    expect(a).toBe(b);
  });

  it("differs from the absent (default) form, including for an empty array", () => {
    const base = computeFilterHash(BASE_CONTEXT);
    expect(computeFilterHash({ ...BASE_CONTEXT, sourceTypes: [] })).not.toBe(base);
    expect(computeFilterHash({ ...BASE_CONTEXT, sourceTypes: ["chunk", "proposition", "summary"] })).not.toBe(base);
  });

  it("rejects a cursor minted under a different source-type set, and accepts a legacy cursor under the default", () => {
    const legacy = encodeCursor(fakeVector(5), computeFilterHash(BASE_CONTEXT), AFTER);
    expect(() => decodeCursorForContext(legacy, BASE_CONTEXT)).not.toThrow();
    expect(() => decodeCursorForContext(legacy, { ...BASE_CONTEXT, sourceTypes: ["summary"] })).toThrow(InvalidCursorError);

    const minted = encodeCursor(fakeVector(5), computeFilterHash({ ...BASE_CONTEXT, sourceTypes: ["chunk", "summary"] }), AFTER);
    expect(() => decodeCursorForContext(minted, { ...BASE_CONTEXT, sourceTypes: ["summary", "chunk"] })).not.toThrow();
    expect(() => decodeCursorForContext(minted, BASE_CONTEXT)).toThrow(InvalidCursorError);
  });
});

describe("cursor extension section (plan-workstream-6.md D3/D6)", () => {
  const meta = (extra: Record<string, unknown>) =>
    Buffer.from(JSON.stringify({ v: 1, filterHash: "h", after: AFTER, ...extra }), "utf8");
  const vec = () => Buffer.alloc(CURSOR_VECTOR_DIMENSIONS * 4);
  const ext = (obj: unknown) => Buffer.from(JSON.stringify(obj), "utf8");
  const raw = (extra: Record<string, unknown>, tail: Buffer) =>
    buildRawCursor(meta(extra), Buffer.concat([vec(), tail]));

  it("round-trips route: lookup", () => {
    const decoded = decodeCursor(encodeCursor(fakeVector(1), "h", AFTER, { route: "lookup" }));
    expect(decoded.route).toBe("lookup");
  });

  it("mints a byte-identical cursor when no route is set, and decodes route undefined", () => {
    const withoutOption = encodeCursor(fakeVector(1), "h", AFTER);
    expect(encodeCursor(fakeVector(1), "h", AFTER, { route: undefined })).toBe(withoutOption);
    expect(decodeCursor(withoutOption).route).toBeUndefined();
  });

  it("rejects an ext length that disagrees with the trailing bytes", () => {
    const body = ext({ route: "lookup" });
    expect(() => decodeCursor(raw({ ext: body.length + 1 }, body))).toThrow(InvalidCursorError);
  });

  it("rejects an ext key with zero trailing bytes, and trailing bytes with no ext key", () => {
    expect(() => decodeCursor(raw({ ext: 5 }, Buffer.alloc(0)))).toThrow(InvalidCursorError);
    expect(() => decodeCursor(raw({}, ext({ route: "lookup" })))).toThrow(InvalidCursorError);
  });

  it("rejects an unknown extension key and a bad route value", () => {
    const unknown = ext({ route: "lookup", extra: 1 });
    expect(() => decodeCursor(raw({ ext: unknown.length }, unknown))).toThrow(InvalidCursorError);
    const bad = ext({ route: "complex" });
    expect(() => decodeCursor(raw({ ext: bad.length }, bad))).toThrow(InvalidCursorError);
  });

  it("rejects an extension longer than 6144 bytes", () => {
    const big = Buffer.alloc(6145, 0x20);
    expect(() => decodeCursor(raw({ ext: big.length }, big))).toThrow(InvalidCursorError);
  });
});

describe("cursor ext.rewrites (plan-workstream-6.md D6)", () => {
  const vector = new Array(384).fill(0.25);
  const after = { score: 0.5, ref: { type: "chunk", id: "c1" } } as CursorAfter;
  const mint = (rewrites?: string[], route?: "lookup") =>
    encodeCursor(vector, "hash", after, { ...(rewrites ? { rewrites } : {}), ...(route ? { route } : {}) });

  it("round-trips worst-case escape-heavy rewrites without exceeding the extension cap", () => {
    const rewrites = Array.from({ length: 3 }, () => "\u0001".repeat(300));
    expect(decodeCursor(mint(rewrites)).rewrites).toEqual(rewrites);
  });

  it.each([0, 1, 2, 3])("round-trips %i rewrites", (n) => {
    const rewrites = Array.from({ length: n }, (_, i) => `rewrite ${i}`);
    expect(decodeCursor(mint(rewrites)).rewrites).toEqual(rewrites);
  });

  it("a cursor without the field decodes to no rewrites and keeps its pre-change bytes", () => {
    expect(decodeCursor(mint()).rewrites).toEqual([]);
    expect(mint()).toBe(encodeCursor(vector, "hash", after));
  });

  it("carries route and rewrites together", () => {
    const d = decodeCursor(mint(["a b"], "lookup"));
    expect([d.route, d.rewrites]).toEqual(["lookup", ["a b"]]);
  });

  it("rejects 4 rewrites, a 301-char rewrite, an empty string and an untrimmed string", () => {
    for (const bad of [["a", "b", "c", "d"], ["x".repeat(301)], [""], [" pad "]]) {
      expect(() => decodeCursor(mint(bad))).toThrow(InvalidCursorError);
    }
  });

  it("accepts a 300-char rewrite", () => {
    expect(decodeCursor(mint(["x".repeat(300)])).rewrites).toEqual(["x".repeat(300)]);
  });

  // Forge a checksum-valid cursor with arbitrary ext bytes.
  function forge(ext: string, declared = Buffer.byteLength(ext)): string {
    const meta = Buffer.from(JSON.stringify({ v: 1, filterHash: "hash", after, ext: declared }), "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(meta.length);
    const vec = Buffer.alloc(384 * 4);
    const payload = Buffer.concat([len, meta, vec, Buffer.from(ext, "utf8")]);
    const sum = createHash("sha256").update(payload).digest().subarray(0, 8);
    return Buffer.concat([sum, payload]).toString("base64");
  }

  it.each([
    ['{"rewrites":[1]}'],
    ['{"rewrites":["a"],"rewrites":["a"]}'],
    ['{"rewrites":["a"],"other":1}'],
    ['{"rewrites":["a"'],
  ])("rejects forged ext %s", (ext) => {
    expect(() => decodeCursor(forge(ext))).toThrow(InvalidCursorError);
  });

  it("rejects a declared length that disagrees with the trailing bytes", () => {
    expect(() => decodeCursor(forge('{"rewrites":["a"]}', 5))).toThrow(InvalidCursorError);
  });

  it("the checksum still covers the extension bytes", () => {
    const raw = Buffer.from(mint(["abc def"]), "base64");
    raw[raw.length - 3] ^= 0xff;
    expect(() => decodeCursor(raw.toString("base64"))).toThrow(InvalidCursorError);
  });

  it("worst-case cursor (3 x 300 chars + route) stays under the documented ~4 KB bound", () => {
    const c = mint(["x".repeat(300), "y".repeat(300), "z".repeat(300)], "lookup");
    expect(c.length).toBeLessThan(4096);
    expect(mint(["short rewrite one"]).length).toBeLessThan(2900);
  });
});

// Measured next_cursor sizes (spec-search.md "Cursor extension section"): real
// cursors via encodeCursor, string length = bytes sent to the calling agent.
describe("cursor size by rewrite count (measured, spec-search.md D6)", () => {
  const typical = (i: number) => `rewrite ${i}: ${"how do customers reset their account password "}`.slice(0, 90).padEnd(90, "x");
  const worst = (i: number) => `${i}`.repeat(300);
  const mint = (texts: string[], route?: "lookup"): number =>
    encodeCursor(fakeVector(1), computeFilterHash(BASE_CONTEXT), AFTER, {
      queryHash: computeQueryHash("what is the pricing model"),
      rerankApplied: true,
      rerankTopN: 30,
      ...(route ? { route } : {}),
      ...(texts.length > 0 ? { rewrites: texts } : {}),
    }).length;

  // [N, max typical length, max worst-case length]. Measured 2432/2588/2712/2836 typical and
  // 2432/2868/3272/3676 worst-case at N=0..3; lookup-only 2468, lookup+3 typical 2860.
  it.each([
    [0, 2500, 2500],
    [1, 2650, 2950],
    [2, 2800, 3350],
    [3, 2900, 3750],
  ])("N=%i rewrites stay within %i chars (typical) / %i chars (300-char texts)", (n, maxTypical, maxWorst) => {
    const t = mint(Array.from({ length: n }, (_, i) => typical(i)));
    const w = mint(Array.from({ length: n }, (_, i) => worst(i)));
    expect(t).toBeLessThanOrEqual(maxTypical);
    expect(w).toBeLessThanOrEqual(maxWorst);
  });

  it("lookup-only and lookup+3-rewrites cursors stay small", () => {
    const lookupOnly = mint([], "lookup");
    const lookup3 = mint([0, 1, 2].map(typical), "lookup");
    expect(lookupOnly).toBeLessThanOrEqual(2550);
    expect(lookup3).toBeLessThanOrEqual(2920);
  });
});

describe("filterHash — viewer (spec-shared-memory.md R8)", () => {
  it("hashes a viewer-less context byte-identically to the pinned pre-viewer value", () => {
    const pinned = createHash("sha256")
      .update(
        '{"accessLevel":"internal","asOf":"2026-07-24T00:00:00Z","includeExpired":false,"includeSuperseded":false,"tenantId":"tenant-1"}',
        "utf8",
      )
      .digest("hex");
    expect(computeFilterHash(BASE_CONTEXT)).toBe(pinned);
    expect(computeFilterHash({ ...BASE_CONTEXT, viewer: null })).toBe(pinned);
    expect(computeFilterHash({ ...BASE_CONTEXT, viewer: undefined })).toBe(pinned);
  });

  it("gives viewer A, viewer B and no viewer distinct hashes", () => {
    const hashes = new Set([
      computeFilterHash({ ...BASE_CONTEXT, viewer: "a" }),
      computeFilterHash({ ...BASE_CONTEXT, viewer: "b" }),
      computeFilterHash(BASE_CONTEXT),
    ]);
    expect(hashes.size).toBe(3);
  });

  it("rejects a cursor across viewers, in both directions, with filter_hash", () => {
    const mint = (viewer?: string | null) =>
      encodeCursor(fakeVector(5), computeFilterHash({ ...BASE_CONTEXT, viewer }), AFTER);
    const reason = (cursor: string, viewer?: string | null) => {
      try {
        decodeCursorForContext(cursor, { ...BASE_CONTEXT, viewer });
      } catch (error) {
        return error instanceof InvalidCursorError ? error.rejection : "other";
      }
      return "accepted";
    };
    expect(reason(mint("a"), "a")).toBe("accepted");
    expect(reason(mint("a"), "b")).toBe("filter_hash");
    expect(reason(mint("a"))).toBe("filter_hash");
    expect(reason(mint(), "a")).toBe("filter_hash");
    expect(reason(mint(null))).toBe("accepted");
  });
});

describe("computeFilterHash group set (plan-memory-groups.md D1)", () => {
  const VIEWED: HardFilterContext = { ...BASE_CONTEXT, viewer: "user:a" };
  const G1 = "11111111-1111-1111-1111-111111111111";
  const G2 = "22222222-2222-2222-2222-222222222222";

  it("a groupless context hashes byte-identically to the pre-groups hash (an empty or absent set adds nothing)", () => {
    expect(computeFilterHash({ ...VIEWED, viewerGroups: [] })).toBe(computeFilterHash(VIEWED));
    expect(computeFilterHash({ ...VIEWED, viewerGroups: undefined })).toBe(computeFilterHash(VIEWED));
  });

  it("differs per set, and is independent of order and duplicates", () => {
    const one = computeFilterHash({ ...VIEWED, viewerGroups: [G1] });
    const two = computeFilterHash({ ...VIEWED, viewerGroups: [G1, G2] });
    expect(one).not.toBe(computeFilterHash(VIEWED));
    expect(one).not.toBe(two);
    expect(computeFilterHash({ ...VIEWED, viewerGroups: [G2, G1, G1] })).toBe(two);
  });

  it("a set with no viewer adds nothing (a group set cannot exist without a member)", () => {
    expect(computeFilterHash({ ...BASE_CONTEXT, viewerGroups: [G1] })).toBe(computeFilterHash(BASE_CONTEXT));
  });

  it("a cursor minted under one group set is refused under another (membership change revokes pagination)", () => {
    const mint = (ctx: HardFilterContext) =>
      encodeCursor(fakeVector(1), computeFilterHash(ctx), { score: 0.5, ref: { type: "chunk", id: "c1" } });
    const cursor = mint({ ...VIEWED, viewerGroups: [G1] });
    expect(decodeCursorForContext(cursor, { ...VIEWED, viewerGroups: [G1] }).after.ref.id).toBe("c1");
    expect(() => decodeCursorForContext(cursor, { ...VIEWED, viewerGroups: [G1, G2] })).toThrow();
    expect(() => decodeCursorForContext(cursor, VIEWED)).toThrow();
  });
});

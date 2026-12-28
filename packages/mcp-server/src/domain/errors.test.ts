import { describe, expect, it } from "vitest";

import {
  ambiguousReference,
  capabilityRequired,
  encodingFailed,
  invalidArgument,
  McpToolError,
  notFound,
  notesFailure,
  NotImplementedUntilPhase6Error,
} from "./errors.js";

describe("McpToolError", () => {
  it("sets name to 'McpToolError' so callers can distinguish it from other thrown errors by name", () => {
    const error = new McpToolError("INVALID_ARGUMENT", "bad input");

    expect(error.name).toBe("McpToolError");
  });

  it("carries the given code, message, and details unchanged", () => {
    const details = { candidates: [{ ref: "doc:1", type: "document" }] };

    const error = new McpToolError("AMBIGUOUS_REFERENCE", "multiple matches", details);

    expect(error.code).toBe("AMBIGUOUS_REFERENCE");
    expect(error.message).toBe("multiple matches");
    expect(error.details).toBe(details);
  });

  it("leaves details undefined when not provided", () => {
    const error = new McpToolError("NOT_FOUND", "missing");

    expect(error.details).toBeUndefined();
  });
});

describe("notFound", () => {
  it("defaults the message to exactly 'not found' when no message is given", () => {
    const error = notFound();

    expect(error.message).toBe("not found");
  });

  it("uses the given message instead of the default when one is provided", () => {
    const error = notFound("document:123 not found");

    expect(error.message).toBe("document:123 not found");
  });

  it("produces a McpToolError with code NOT_FOUND", () => {
    const error = notFound();

    expect(error).toBeInstanceOf(McpToolError);
    expect(error.code).toBe("NOT_FOUND");
  });
});

describe("invalidArgument", () => {
  it("produces a McpToolError with code INVALID_ARGUMENT and the given message", () => {
    const error = invalidArgument("depth must be between 0 and 3");

    expect(error).toBeInstanceOf(McpToolError);
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toBe("depth must be between 0 and 3");
  });
});

describe("ambiguousReference", () => {
  it("produces a McpToolError with code AMBIGUOUS_REFERENCE and the candidates wrapped in details", () => {
    const candidates = [
      { ref: "doc:1", type: "document" },
      { ref: "doc:2", type: "document" },
    ];

    const error = ambiguousReference("multiple candidates match 'pricing'", candidates);

    expect(error).toBeInstanceOf(McpToolError);
    expect(error.code).toBe("AMBIGUOUS_REFERENCE");
    expect(error.message).toBe("multiple candidates match 'pricing'");
    expect(error.details).toEqual({ candidates });
  });
});

// docs/plans/plan-axi-mcp-adaptation.md Phase 3 Step 3 (spec-axi.md
// Reliability NFR) — matching this file's existing per-helper convention
// (notFound/invalidArgument/ambiguousReference above) rather than only
// exercising `encodingFailed` indirectly via tool-registrations.ts's call
// sites.
describe("encodingFailed", () => {
  it("produces a McpToolError with code INVALID_ARGUMENT (the sanctioned reuse per spec-axi.md's Reliability NFR)", () => {
    const error = encodingFailed(new Error("boom"));

    expect(error).toBeInstanceOf(McpToolError);
    expect(error.code).toBe("INVALID_ARGUMENT");
  });

  it("includes an Error cause's message in the resulting error message", () => {
    const error = encodingFailed(new Error("TOON encoding is disabled (TOON_ENCODING_ENABLED=false)"));

    expect(error.message).toBe("response encoding failed: TOON encoding is disabled (TOON_ENCODING_ENABLED=false)");
  });

  it("stringifies a non-Error cause rather than throwing while trying to read .message off it", () => {
    const error = encodingFailed("a raw string throw");

    expect(error.message).toBe("response encoding failed: a raw string throw");
  });

  it("stringifies a thrown object with no .message property without crashing", () => {
    const error = encodingFailed({ some: "object" });

    expect(error.message).toContain("response encoding failed:");
    expect(error).toBeInstanceOf(McpToolError);
  });

  it("leaves details undefined — encodingFailed carries no structured details payload", () => {
    const error = encodingFailed(new Error("boom"));

    expect(error.details).toBeUndefined();
  });
});

describe("NotImplementedUntilPhase6Error", () => {
  it("sets name to 'NotImplementedUntilPhase6Error'", () => {
    const error = new NotImplementedUntilPhase6Error("knowhow://documents");

    expect(error.name).toBe("NotImplementedUntilPhase6Error");
  });

  it("includes the resource URI in the message", () => {
    const error = new NotImplementedUntilPhase6Error("knowhow://stats");

    expect(error.message).toBe(
      "knowhow://stats: not implemented until Phase 6 (its data path is search/'s Inventory port over indexing/'s IndexQuery list* inventory arm, which does not exist yet)",
    );
  });

  it("is a real Error instance so it propagates like any other thrown error", () => {
    const error = new NotImplementedUntilPhase6Error("knowhow://documents");

    expect(error).toBeInstanceOf(Error);
  });
});

describe("memory error helpers", () => {
  it.each(["no_capability", "no_member", "not_owner"] as const)("capabilityRequired carries denied_reason %s", (reason) => {
    const e = capabilityRequired(reason, "denied");
    expect(e.code).toBe("CAPABILITY_REQUIRED");
    expect(e.details).toEqual({ denied_reason: reason });
  });

  it("notesFailure carries the notes code in details.code under the given top-level code", () => {
    const e = notesFailure("INVALID_ARGUMENT", "possible_secret", "no", { pattern: "aws" });
    expect(e.code).toBe("INVALID_ARGUMENT");
    expect(e.details).toEqual({ code: "possible_secret", pattern: "aws" });
  });
});

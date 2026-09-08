// Unit tests for the typed degradation vocabulary (spec-search.md
// "Degradation and failure handling"; docs/plans/plan-phase-4.md
// "E. Degradation"). These types/helpers carry no behavior of their own
// (the degradation BEHAVIOR is a later app-layer stage) - tests here just
// pin the shapes so a later stage's app-layer code can rely on them.

import { describe, expect, it } from "vitest";
import { ambiguousReference, IndexQueryUnavailable, NOT_FOUND, SearchUnavailable } from "./degradation.js";

describe("degradation vocabulary", () => {
  it("NOT_FOUND is a stable, discriminable value (never thrown)", () => {
    expect(NOT_FOUND).toEqual({ kind: "NotFound" });
  });

  it("ambiguousReference carries the resolved candidates for the caller to disambiguate", () => {
    const candidates = [
      { id: "e1", name: "PricingEngine", type: "service", metadata: {} },
      { id: "e2", name: "PricingEngine", type: "team", metadata: {} },
    ];
    const result = ambiguousReference(candidates);
    expect(result).toEqual({ kind: "AmbiguousReference", candidates });
  });

  it("SearchUnavailable is a distinguishable typed Error carrying an optional cause", () => {
    const cause = new Error("embedder timed out");
    const err = new SearchUnavailable("Embedder.embed failed", cause);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("SearchUnavailable");
    expect(err.cause).toBe(cause);
  });

  it("SearchUnavailable prefixes the message with 'search unavailable: ' and the given reason", () => {
    const err = new SearchUnavailable("Embedder.embed failed");
    expect(err.message).toBe("search unavailable: Embedder.embed failed");
  });

  it("SearchUnavailable has no cause when none is given", () => {
    const err = new SearchUnavailable("Embedder.embed failed");
    expect(err.cause).toBeUndefined();
  });

  it("IndexQueryUnavailable is distinct from SearchUnavailable (different call-site framing)", () => {
    const err = new IndexQueryUnavailable("getDetail timed out");
    expect(err.name).toBe("IndexQueryUnavailable");
    expect(err).not.toBeInstanceOf(SearchUnavailable);
  });

  it("IndexQueryUnavailable prefixes the message with 'index query unavailable: ' and the given reason", () => {
    const err = new IndexQueryUnavailable("getDetail timed out");
    expect(err.message).toBe("index query unavailable: getDetail timed out");
  });
});

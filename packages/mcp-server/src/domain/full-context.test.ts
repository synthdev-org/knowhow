import { describe, expect, it, vi } from "vitest";

import { resolveUseCompact } from "./full-context.js";

describe("resolveUseCompact", () => {
  it("returns compact when the flag is on and full_context is omitted", () => {
    expect(resolveUseCompact({ compactFactContextEnabled: true }, undefined)).toBe(true);
  });

  it("returns full when the flag is off, regardless of full_context", () => {
    expect(resolveUseCompact({ compactFactContextEnabled: false }, undefined)).toBe(false);
    expect(resolveUseCompact({ compactFactContextEnabled: false }, true)).toBe(false);
  });

  it("full_context: true always wins over the flag being on", () => {
    expect(resolveUseCompact({ compactFactContextEnabled: true }, true)).toBe(false);
  });

  it("full_context: false behaves the same as omitted", () => {
    expect(resolveUseCompact({ compactFactContextEnabled: true }, false)).toBe(true);
  });

  it("calls onFullContextRequested iff full_context is explicitly true", () => {
    const onFullContextRequested = vi.fn();
    resolveUseCompact({ compactFactContextEnabled: true, onFullContextRequested }, true);
    expect(onFullContextRequested).toHaveBeenCalledTimes(1);
  });

  it("does not call onFullContextRequested when full_context is false or omitted", () => {
    const onFullContextRequested = vi.fn();
    resolveUseCompact({ compactFactContextEnabled: true, onFullContextRequested }, false);
    resolveUseCompact({ compactFactContextEnabled: true, onFullContextRequested }, undefined);
    expect(onFullContextRequested).not.toHaveBeenCalled();
  });

  it("tolerates a missing onFullContextRequested callback", () => {
    expect(() => resolveUseCompact({ compactFactContextEnabled: true }, true)).not.toThrow();
  });
});

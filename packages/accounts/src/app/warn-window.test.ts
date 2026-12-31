import { describe, expect, it } from "vitest";

import { createWarnWindow } from "./warn-window.js";

describe("createWarnWindow", () => {
  it("admits the first line of a key with nothing held back, holds the rest of the window, then admits with the count", () => {
    let now = 1000;
    const w = createWarnWindow(60_000, () => now);

    expect(w.admit("a")).toBe(0);
    now += 59_999;
    expect([w.admit("a"), w.admit("a")]).toEqual([undefined, undefined]);
    now += 1;
    expect(w.admit("a")).toBe(2);
    now += 60_000;
    expect(w.admit("a")).toBe(0);
  });

  it("keeps a window per key", () => {
    const w = createWarnWindow(60_000, () => 0);

    expect([w.admit("a"), w.admit("b"), w.admit("a"), w.admit("b")]).toEqual([0, 0, undefined, undefined]);
  });
});

import { describe, expect, it } from "vitest";

import { classifyError } from "./error-class.js";

describe("classifyError", () => {
  it("returns null when there is no error", () => {
    expect(classifyError(null)).toBeNull();
  });

  it.each(["Entity failed to be updated: 3", "tuple concurrently updated", "doc-1: ENTITY FAILED TO BE UPDATED: 9"])(
    "classifies the AGE concurrent-update family as transient (%s)",
    (message) => {
      expect(classifyError(message)).toBe("transient");
    },
  );

  it("classifies anything else as persistent", () => {
    expect(classifyError("401 Unauthorized")).toBe("persistent");
  });
});

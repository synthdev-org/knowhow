import { afterEach, describe, expect, it, vi } from "vitest";

import { loadActivityConfig } from "./activity.config.js";

describe("loadActivityConfig", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("defaults to enabled", () => {
    vi.stubEnv("ACTIVITY_ENABLED", undefined as unknown as string);
    expect(loadActivityConfig().enabled).toBe(true);
  });

  it("is disabled only by the literal string false", () => {
    vi.stubEnv("ACTIVITY_ENABLED", "false");
    expect(loadActivityConfig().enabled).toBe(false);
    vi.stubEnv("ACTIVITY_ENABLED", "0");
    expect(loadActivityConfig().enabled).toBe(true);
  });
});

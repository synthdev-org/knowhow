import { afterEach, describe, expect, it } from "vitest";

import { loadTier1PluginConfig } from "./tier1-plugin.config.js";

function clearTier1PluginEnv(): void {
  delete process.env.TIER1_PLUGIN_ENABLED;
}

afterEach(() => {
  clearTier1PluginEnv();
});

describe("loadTier1PluginConfig", () => {
  it("defaults enabled to true when TIER1_PLUGIN_ENABLED is unset", () => {
    clearTier1PluginEnv();
    expect(loadTier1PluginConfig().enabled).toBe(true);
  });

  it("defaults enabled to true on a typo'd value, never silently disabling (ADR 0009's operator-facing lever)", () => {
    process.env.TIER1_PLUGIN_ENABLED = "flase";
    expect(loadTier1PluginConfig().enabled).toBe(true);
  });

  it("disables only on the literal string 'false'", () => {
    process.env.TIER1_PLUGIN_ENABLED = "false";
    expect(loadTier1PluginConfig().enabled).toBe(false);
  });

  it("stays enabled for an empty string", () => {
    process.env.TIER1_PLUGIN_ENABLED = "";
    expect(loadTier1PluginConfig().enabled).toBe(true);
  });
});

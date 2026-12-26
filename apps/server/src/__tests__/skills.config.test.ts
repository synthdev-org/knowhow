import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadSkillsConfig } from "../config/skills.config.js";

afterEach(() => vi.unstubAllEnvs());

describe("loadSkillsConfig", () => {
  it("parses SKILLS_HTTP_PORT when set", () => {
    vi.stubEnv("SKILLS_HTTP_PORT", "3300");
    expect(loadSkillsConfig().port).toBe(3300);
  });

  it("leaves the port undefined when SKILLS_HTTP_PORT is unset", () => {
    vi.stubEnv("SKILLS_HTTP_PORT", undefined);
    expect(loadSkillsConfig().port).toBeUndefined();
  });

  it("points at the skill file that ships in this repo", () => {
    expect(existsSync(loadSkillsConfig().skillFile)).toBe(true);
  });

  it("points at the installer that ships in this repo", () => {
    expect(existsSync(loadSkillsConfig().installFile)).toBe(true);
  });

  it("reads the installer's default base URL from SKILLS_AXI_BASE_URL", () => {
    vi.stubEnv("SKILLS_AXI_BASE_URL", "https://dl.example/axi");
    expect(loadSkillsConfig().axiBaseUrl).toBe("https://dl.example/axi");
  });

  it.each(["https://dl.example/x}$(id)", "https://user:pw@dl.example/axi", "ftp://dl.example", "https://dl.example/a b", "dl.example"])("rejects SKILLS_AXI_BASE_URL %s", (value) => {
    vi.stubEnv("SKILLS_AXI_BASE_URL", value);
    expect(() => loadSkillsConfig()).toThrow(/SKILLS_AXI_BASE_URL/);
  });
});

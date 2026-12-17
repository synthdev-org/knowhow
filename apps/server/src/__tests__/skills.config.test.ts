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
});

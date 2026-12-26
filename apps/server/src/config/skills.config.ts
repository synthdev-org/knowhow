// Config namespace: SKILLS_* (architecture rule 13).
import { fileURLToPath } from "node:url";

import { parseOptionalPort } from "./parse-port.js";

// Four levels up from apps/server/{src,dist}/config/ (and from the bundle at
// apps/server/dist/bundle/) is the repo / runtime root.
const SKILL_FILE = fileURLToPath(new URL("../../../../apps/server/public/skills/knowhow/SKILL.md", import.meta.url));

const INSTALL_FILE = fileURLToPath(new URL("../../../../apps/server/public/install.sh", import.meta.url));

export interface SkillsConfig {
  port?: number;
  skillFile: string;
  installFile: string;
  // Default release base URL baked into /install.sh (SKILLS_AXI_BASE_URL).
  axiBaseUrl?: string;
}

// The value is spliced into the served shell script, so only URL-safe characters are accepted.
// No `@`: a userinfo part would publish credentials in the world-readable script.
const SAFE_BASE_URL = /^https?:\/\/[A-Za-z0-9._~:/%+-]+$/;

export function loadSkillsConfig(): SkillsConfig {
  const rawBaseUrl = process.env.SKILLS_AXI_BASE_URL?.trim();
  const axiBaseUrl = rawBaseUrl === "" ? undefined : rawBaseUrl;
  if (axiBaseUrl !== undefined && !SAFE_BASE_URL.test(axiBaseUrl)) {
    throw new Error("SKILLS_AXI_BASE_URL must be an http(s) URL made of letters, digits and . _ ~ : / % + - only");
  }
  return {
    port: parseOptionalPort("SKILLS_HTTP_PORT", process.env.SKILLS_HTTP_PORT),
    skillFile: SKILL_FILE,
    installFile: INSTALL_FILE,
    axiBaseUrl,
  };
}

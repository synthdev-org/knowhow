// Config namespace: SKILLS_* (architecture rule 13).
import { fileURLToPath } from "node:url";

import { parseOptionalPort } from "./parse-port.js";

// Four levels up from apps/server/{src,dist}/config/ (and from the bundle at
// apps/server/dist/bundle/) is the repo / runtime root.
const SKILL_FILE = fileURLToPath(new URL("../../../../apps/server/public/skills/knowhow/SKILL.md", import.meta.url));

export interface SkillsConfig {
  port?: number;
  skillFile: string;
}

export function loadSkillsConfig(): SkillsConfig {
  return { port: parseOptionalPort("SKILLS_HTTP_PORT", process.env.SKILLS_HTTP_PORT), skillFile: SKILL_FILE };
}

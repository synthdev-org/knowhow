// R13: `enforced` only through a mechanical gate link. A CI/hook command unit is its own link; a config unit (E1-E4) is enforced when a CI/hook command
// (or a root package.json script that one runs, transitively) invokes its tool; a script unit (E7) when a gate command runs it. A PROSE unit is never
// `enforced` in v1: no mechanical link exists from a sentence to a gate. Only the root package.json's scripts resolve (a `-r`/`--filter` fan-out is not followed).
import type { RuleSourceClass, RuleUnit } from "../dtos.js";
import { commandSegments, gateToolsOf, scriptInvoked } from "./grammar.js";

const TOOLS_OF: Partial<Record<RuleSourceClass, readonly string[]>> = {
  "dep-cruiser": ["depcruise", "dependency-cruiser"],
  eslint: ["eslint"],
  biome: ["biome"],
  tsconfig: ["tsc"],
};
interface Link {
  path: string;
  line: number;
}

export function resolveEnforcement(units: RuleUnit[]): void {
  const toolLinks = new Map<string, Link[]>();
  const scriptLinks = new Map<string, Link[]>();
  const add = (m: Map<string, Link[]>, k: string, l: Link): void => {
    const arr = m.get(k) ?? [];
    if (arr.length < 3 && !arr.some((x) => x.path === l.path && x.line === l.line)) arr.push(l);
    m.set(k, arr);
  };
  const rootScripts = new Map<string, string>();
  for (const u of units) {
    if (u.sourceClass === "scripts" && u.path === "package.json") {
      const m = /^"([^"]+)":\s*"(.*)"$/.exec(u.text);
      if (m) rootScripts.set(m[1], m[2]);
    }
  }
  const visit = (cmd: string, link: Link, seen: Set<string>): void => {
    for (const seg of commandSegments(cmd)) {
      const tool = gateToolsOf(seg);
      if (tool !== null) add(toolLinks, tool.split(" ")[0], link);
      const s = scriptInvoked(seg);
      if (s !== null && !seen.has(s)) {
        seen.add(s);
        add(scriptLinks, s, link);
        const body = rootScripts.get(s);
        if (body !== undefined) visit(body.replace(/\\"/g, '"'), link, seen);
      }
    }
  };
  for (const u of units) if (u.sourceClass === "ci" || u.sourceClass === "hooks") visit(u.text, { path: u.path, line: u.startLine }, new Set());
  for (const u of units) {
    u.enforcement = "documented";
    u.gateLinks = [];
    if (u.sourceClass === "ci" || u.sourceClass === "hooks") {
      u.enforcement = "enforced";
      u.gateLinks = [{ path: u.path, line: u.startLine }];
    } else if (u.sourceClass === "scripts" && u.path === "package.json") {
      const key = /^"([^"]+)"/.exec(u.text)?.[1];
      const links = key === undefined ? undefined : scriptLinks.get(key);
      if (links?.length) { u.enforcement = "enforced"; u.gateLinks = links.slice(0, 3); }
    } else {
      const tools = TOOLS_OF[u.sourceClass];
      const links = tools?.flatMap((t) => toolLinks.get(t) ?? []).slice(0, 3) ?? [];
      if (links.length > 0) { u.enforcement = "enforced"; u.gateLinks = links; }
    }
  }
}

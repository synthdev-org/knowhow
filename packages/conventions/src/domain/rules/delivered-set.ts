// The delivered set (R16): text an agent already receives without us (root README, root auto-loaded agent files). A candidate that restates it is
// abstained; a candidate whose own source is in it is abstained too.
import { splitSentences } from "./grammar.js";
import { normaliseRuleSpan } from "./normalise.js";

const ROOT_AGENT_FILE = /^(?:AGENTS\.md|CLAUDE\.md|GEMINI\.md|\.cursorrules|\.github\/copilot-instructions\.md)$/;
const ROOT_README = /^README$|^README\.[A-Za-z]+$/;

export const isDeliveredAgentFile = (path: string): boolean => ROOT_AGENT_FILE.test(path);
export const isDeliveredPath = (path: string): boolean => ROOT_AGENT_FILE.test(path) || ROOT_README.test(path);

/** Lowercase alphanumeric token set. */
export function tokenSet(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Token sets of every sentence of the delivered files (all sentences, not only rule-shaped: the README may state a rule loosely). */
export function deliveredSentenceSets(files: readonly { path: string; content: string }[]): Set<string>[] {
  const out: Set<string>[] = [];
  for (const f of files) {
    if (!isDeliveredPath(f.path)) continue;
    for (const line of f.content.split("\n")) {
      if (line.length > 4000) continue;
      for (const [a, b] of splitSentences(line)) out.push(tokenSet(normaliseRuleSpan(line.slice(a, b))));
    }
  }
  return out;
}

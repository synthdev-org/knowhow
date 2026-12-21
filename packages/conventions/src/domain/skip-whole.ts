// The one verdict on a file that must contribute NOTHING to any stage, its path included (S-N2, reviewer B 2026-12-19; agent-assessed,
// owner may overrule). Decided once in `BuildDeterministicEvidence` before any extractor, resolver or framework probe sees the file list,
// so a per-module eligibility check cannot drift. Tiers: (1) a secret-bearing name; (2) a secret marker in a non-source file (a source
// file may legitimately mention the marker text, e.g. a detector); (3) for infra-class files only (Dockerfile, yaml, Jenkinsfile): over
// the size cap, or anything the redactor flags. The redactor tier stays infra-class so a false positive on package.json cannot erase
// workspace detection.
import { MAX_INFRA_FILE_CHARS } from "./caps.js";
import { redact } from "./redaction.js";
import { isSensitivePath } from "./sensitive-names.js";

export const SECRET_MARKERS = /kind:\s*Secret\b|\$ANSIBLE_VAULT/;
const SOURCE_CODE = /\.(?:[cm]?[jt]sx?|py|go|java|kt|php|rb|rs|cs|swift|scala|sh)$/;
const INFRA_CLASS = /(?:^|\/)(?:Dockerfile(?:\.[^/]*)?|[^/]*\.Dockerfile|Jenkinsfile|[^/]*(?<!lock)\.ya?ml)$/;

// P1 (agent-assessed 2026-12-19; owner may overrule): an assignment whose value is a pure reference is no secret; blanked before the
// redactor so only a literal can make a file unsafe, here at the one choke point so every stage agrees.
const REFERENCE_VALUE = /=["']?\$(?:\{\w{1,100}\}|\w{1,100}|\([^)\n]{0,200}\))["']?(?=[\s;&|)]|$)/gm;
export const neutraliseReferences = (content: string): string => content.replace(REFERENCE_VALUE, "= ");


/** Content a structural reader may not use: over the size cap, or flagged by the redactor. */
export function contentUnsafe(path: string, content: string): boolean {
  if (content.length > MAX_INFRA_FILE_CHARS) return true;
  const r = redact(neutraliseReferences(content), path);
  return r.status !== "ok" || Object.keys(r.redactions).length > 0;
}

export function skippedWhole(path: string, content?: string): boolean {
  if (isSensitivePath(path)) return true;
  if (content === undefined) return false;
  if (!SOURCE_CODE.test(path) && SECRET_MARKERS.test(content)) return true;
  return INFRA_CLASS.test(path) && contentUnsafe(path, content);
}

/** Fail closed: an infra-class file the stage meant to read but could not (batch or byte cap) is unverifiable, so it is skipped whole too. */
export function unverifiableUnread(path: string): boolean {
  return INFRA_CLASS.test(path);
}

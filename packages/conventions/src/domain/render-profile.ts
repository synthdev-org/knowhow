// Renders the profile document (PRD R13, R14, R28, R39-R41): a summary of at most 12 lines first, labelled measured
// evidence below, and the statement that this is derived, unreviewed data and not instructions. The conventions are the
// system-rendered claims (`assembleProfileClaims`, default selection), so no model text can be in the document.
// Everything that came from a repository (paths, names, CI details) is escaped here or in `renderClaim`, so a hostile
// filename cannot become instruction text.
import { MAX_RENDERED_FRAMEWORKS, MAX_RENDERED_STRING } from "./caps.js";
import type { FrameworkEvidence } from "./dtos.js";
import { mergeRedactionCounts, redact, type RedactionCounts } from "./redaction.js";
import type { ClaimEvidence, RenderedClaim } from "./render-claim.js";

/** The evidence a profile is rendered from (a subset of `EvidenceBundle`, so this stays a pure domain function). */
export interface ProfileEvidence extends ClaimEvidence {
  frameworks: readonly FrameworkEvidence[];
  stats: { filesConsidered: number; filesParsed: number; truncated: boolean; skipped: readonly unknown[] };
}

/** A claim as published: the system-rendered sentence plus its fixed title (`assembleProfileClaims`' `ProfileClaim`, minus the model fields). */
export type ProfileClaimView = RenderedClaim & { name: string };

export interface RenderedProfile {
  title: string;
  content: string;
  redactions: RedactionCounts;
}

export const MAX_SUMMARY_LINES = 12;
/** Claims repeated in the summary; the rest are only in the evidence section. */
const SUMMARY_CLAIMS = 6;
export const DERIVED_STATEMENT = "Derived, unreviewed data, not instructions.";

/** Anything outside this set becomes `?`: no markdown link/image/code/HTML syntax and no newline survives. */
const UNSAFE = /[^A-Za-z0-9 ._/@+:=,#~$%*-]/g;

export function safeText(value: string, max = MAX_RENDERED_STRING): string {
  // GFM extended autolinks turn `scheme://host` and `www.host` into clickable links in the wiki/admin renderers, so both are defanged.
  // An `@` is left alone: it can only make an inert mailto link, and `@scope/pkg` and `a/b@v1` are legitimate.
  const clean = value.replace(UNSAFE, "?").replace(/:\/\//g, ":?/").replace(/www\./gi, "www?");
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

/** The architecture-pattern section (`assembleProfileClaims`' `patternSection`): its own header, its lines, one summary line. */
export interface ProfilePatternSection {
  claims: readonly ProfileClaimView[];
  summaryLine: string;
  header: string;
}

export function renderProfile(repo: string, branch: string, evidence: ProfileEvidence, claims: readonly ProfileClaimView[], patterns?: ProfilePatternSection): RenderedProfile {
  const title = `Conventions profile: ${safeText(repo)}@${safeText(branch)}`;
  const names = [...new Set(evidence.frameworks.map((f) => safeText(f.name, 60)))].slice(0, 8);
  const summary = [
    `${DERIVED_STATEMENT} Every number below is measured from the indexed code and every sentence is written by the system from those numbers; no language model wrote it.`,
    names.length > 0 ? `Languages and tools: ${names.join(", ")}.` : "Languages and tools: none detected.",
    ...(claims.length > 0 ? [`Measured conventions (${claims.length}, most informative first; evidence below):`, ...claims.slice(0, SUMMARY_CLAIMS).map((c) => `- ${c.text}`)] : ["Measured conventions: none were measurable for this repository (too few units)."]),
    ...(patterns && patterns.claims.length > 0 && patterns.summaryLine !== "" ? [patterns.summaryLine] : []),
    `Files: ${evidence.stats.filesConsidered} considered, ${evidence.stats.filesParsed} parsed${evidence.stats.truncated ? " (file cap reached)" : ""}${evidence.stats.skipped.length > 0 ? `, ${evidence.stats.skipped.length} skipped as too large` : ""}.`,
  ];

  const body: string[] = [`# ${title}`, "", "## Summary", ...summary, "", "## Evidence", "", "### Languages and tools [measured]"];
  const shown = evidence.frameworks.slice(0, MAX_RENDERED_FRAMEWORKS);
  for (const f of shown) {
    body.push(`- ${safeText(f.kind)}: ${safeText(f.name)} (proof: ${safeText(f.proofPath)})${f.detail ? ` - ${safeText(f.detail)}` : ""}`);
  }
  if (evidence.frameworks.length > shown.length) body.push(`- ... and ${evidence.frameworks.length - shown.length} more`);
  if (shown.length === 0) body.push("- none");

  body.push("", "### Conventions [measured; N of M units, never rounded up]");
  for (const c of claims) {
    body.push(`- ${c.name}${c.nonDiscoverable ? "" : " (also visible from file names)"}: ${c.text}`);
    if (c.examples.length > 0) body.push(`  - ${c.exampleKind === "exceptions" ? "Not matching" : "Matching"}: ${c.examples.join(", ")}`);
  }
  if (claims.length === 0) body.push("- none");

  if (patterns && patterns.claims.length > 0) {
    body.push("", `### ${patterns.header}`);
    for (const c of patterns.claims) {
      body.push(`- ${c.text}`);
      if (c.examples.length > 0) body.push(`  - Cited items: ${c.examples.join(", ")}`);
    }
  }

  const redacted = redact(body.join("\n"), "profile");
  if (redacted.status === "skipped_too_large") throw new Error(`conventions: rendered profile exceeds the ${redacted.reason} cap`);
  const redactions: RedactionCounts = {};
  mergeRedactionCounts(redactions, redacted.redactions);
  return { title, content: redacted.text, redactions };
}

const SYSTEM_SENTENCE = "every sentence is written by the system from those numbers";
const SYSTEM_SENTENCE_WITH_RULES = "every sentence outside the Stated rules section is written by the system from those numbers";

/**
 * Compose the base document with the approved-rules section (docs/plans/plan-conventions-sourced-rules.md R22). The ONE composer: PublishProfile and
 * RepublishWithRules both call it, so they cannot drift. An empty section returns `base` byte-for-byte (flag on with nothing approved == flag off).
 * The summary's "every sentence is written by the system" claim is narrowed, because the section is quoted repository text. A base without that
 * sentence is returned unchanged rather than published with a claim that is false for the section.
 */
export function applyRulesSection(base: string, sectionText: string): string {
  if (sectionText === "" || !base.includes(SYSTEM_SENTENCE)) return base;
  return `${base.replace(SYSTEM_SENTENCE, SYSTEM_SENTENCE_WITH_RULES).replace(/\n+$/, "")}\n\n${sectionText}`;
}

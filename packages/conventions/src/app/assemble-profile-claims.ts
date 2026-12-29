// Composes the system-rendered claims (PRD R39-R42): subjects from the evidence, vacuous ones suppressed, each
// rendered from its own numbers, then the deterministic default selection. Pure: no model call, no port.
import { defaultSelection } from "../domain/claim-informativeness.js";
import type { FrameworkEvidence } from "../domain/dtos.js";
import { findTemplate, type ClaimTemplate, type MeasureModule } from "../domain/measure/module.js";
import { MEASURE_MODULES, registryTemplates } from "../domain/measure/registry.js";
import { PATTERN_CATALOG } from "../domain/patterns/catalog/index.js";
import { evaluatePatterns, patternDispositions, type PatternOutcome, type PatternSignature } from "../domain/patterns/engine.js";
import { PATTERN_SECTION_HEADER, PATTERN_TITLE, patternSummaryLine, selectPatternClaims } from "../domain/patterns/render.js";
import { claimSubjectsFrom, renderClaim, sameFactOf, subjectId, type ClaimEvidence, type LegacyClaimKind, type RenderedClaim } from "../domain/render-claim.js";
import { suppressVacuousItems, type SuppressedSubject } from "../domain/suppress-vacuous-items.js";
import { isDisabledItem } from "./run-measure-modules.js";

export interface ProfileClaim extends RenderedClaim {
  /** A fixed per-kind title. */
  name: string;
}

/** The default profile length (flat cap on published claims). */
export const MAX_SELECTED_ITEMS = 12;

/** The published architecture-pattern lines, their own profile section (never part of the flat selection). */
export interface PatternSection {
  claims: ProfileClaim[];
  /** The one summary line ("" when no label is published). */
  summaryLine: string;
  header: string;
}

export interface AssembledClaims {
  claims: ProfileClaim[];
  /** Evidence items dropped as vacuous, with the rule that dropped them. */
  suppressed: SuppressedSubject[];
  /** Present only when at least one label is published (so the default profile is byte-identical to the pre-catalog one). */
  patternSection?: PatternSection;
  /** One entry per catalog pattern: published, or the reason it was withheld (for `conventions_pattern_labels_total`). */
  patternDispositions: ReturnType<typeof patternDispositions>;
}

/** Fixed titles of the built-in kinds. A registered module's kind takes its title from its template (`claimTitle`). */
export const DEFAULT_NAMES: Record<LegacyClaimKind, string> = {
  "import-boundary": "Import boundary",
  "data-ownership": "Data ownership",
  "config-namespacing": "Config namespacing",
  "config-dynamic-reads": "Dynamic config reads",
  "interface-placement": "Interface placement",
  "composition-root": "Composition root",
  "file-conventions": "File conventions",
  "test-conventions": "Test conventions",
  "package-graph": "Package graph",
  layering: "Layering",
  "dependency-direction": "Dependency direction",
};

/** The switches an operator controls that reach claim assembly. */
export interface AssembleOptions {
  maxItems?: number;
  /** CONVENTIONS_DISABLED_ITEMS: exact ids or `prefix*`. Item ids are removed at the evidence stage; `pattern:<id>` / `pattern:*` entries switch labels off here. */
  disabledItems?: readonly string[];
  /** CONVENTIONS_PATTERNS_ENABLED. */
  patternsEnabled?: boolean;
  /** Templates to render with; default the registry's. A test injects its own. */
  templates?: readonly ClaimTemplate[];
  /** The registered modules, to tell a released item from a hidden experimental one; default the registry's. */
  modules?: readonly MeasureModule[];
  /** The pattern catalog; default the shipped one. */
  catalog?: readonly PatternSignature[];
}

/** An item belongs to an experimental module (and to no released one): it can be measured for evaluation but never lifts a label. */
function releasedTest(modules: readonly MeasureModule[]): (itemId: string) => boolean {
  const released = modules.filter((m) => m.status === "released").flatMap((m) => [...m.templates]);
  const hidden = modules.filter((m) => m.status !== "released").flatMap((m) => [...m.templates]);
  return (id) => findTemplate(released, id) !== undefined || findTemplate(hidden, id) === undefined;
}

const REGISTRY_TEMPLATES: readonly ClaimTemplate[] = registryTemplates();

/** The fixed title of a claim kind: the built-in table, else the registered template that introduced the kind, else the kind itself. */
export function claimTitle(kind: string, templates: readonly ClaimTemplate[] = REGISTRY_TEMPLATES): string {
  return Object.hasOwn(DEFAULT_NAMES, kind) ? DEFAULT_NAMES[kind as LegacyClaimKind] : (templates.find((t) => t.kind === kind)?.title ?? kind);
}

export function assembleProfileClaims(evidence: ClaimEvidence & { frameworks?: readonly Pick<FrameworkEvidence, "kind">[] }, options: AssembleOptions = {}): AssembledClaims {
  const max = options.maxItems ?? MAX_SELECTED_ITEMS;
  const templates = options.templates ?? REGISTRY_TEMPLATES;
  const { kept, suppressed, sentenceSuppressed } = suppressVacuousItems(claimSubjectsFrom(evidence), { packages: evidence.packageGraph.packages, templates });
  const noSentence = new Set(sentenceSuppressed.map((x) => x.id));
  suppressed.push(...sentenceSuppressed);
  const rendered: RenderedClaim[] = [];
  for (const s of kept) {
    if (noSentence.has(subjectId(s))) continue; // evidence only: the pattern engine below still reads it
    const c = renderClaim(s, templates);
    if (c) rendered.push(c);
  }
  // One fact, one claim (T5): of claims sharing a `sameFact` key the built-in family's (no registered template) wins, else the first.
  const registered = (c: RenderedClaim): boolean => findTemplate(templates, c.evidenceItemId) !== undefined;
  const winner = new Map<string, RenderedClaim>();
  const factOf = (c: RenderedClaim): string | undefined => sameFactOf(c.evidenceItemId, templates);
  for (const c of rendered) {
    const k = factOf(c);
    if (k !== undefined && (!winner.has(k) || (registered(winner.get(k) as RenderedClaim) && !registered(c)))) winner.set(k, c);
  }
  const unique = rendered.filter((c) => factOf(c) === undefined || winner.get(factOf(c)!) === c);
  for (const c of rendered) if (!unique.includes(c)) suppressed.push({ id: c.evidenceItemId, reason: "duplicate_fact" });
  const claims = defaultSelection(unique, max).map((c): ProfileClaim => ({ ...c, name: claimTitle(c.kind, templates) }));

  const disabled = options.disabledItems ?? [];
  const outcomes: PatternOutcome[] = evaluatePatterns(
    options.catalog ?? PATTERN_CATALOG,
    {
      items: kept.flatMap((k) => (k.kind === "measured" ? [k.item] : [])),
      isReleased: releasedTest(options.modules ?? MEASURE_MODULES),
      isItemDisabled: (id) => isDisabledItem(id, disabled),
      isPatternDisabled: (id) => isDisabledItem(id, disabled),
      packageGraph: evidence.packageGraph,
      layerLayering: evidence.layerLayering,
      frameworks: evidence.frameworks,
    },
    { enabled: options.patternsEnabled === true },
  );
  const patternClaims = selectPatternClaims(outcomes).map((c): ProfileClaim => ({ ...c, name: PATTERN_TITLE }));
  const patternSection = patternClaims.length > 0 ? { claims: patternClaims, summaryLine: patternSummaryLine(outcomes, patternClaims), header: PATTERN_SECTION_HEADER } : undefined;
  return { claims, suppressed, ...(patternSection ? { patternSection } : {}), patternDispositions: patternDispositions(outcomes) };
}

// Composes the system-rendered claims (PRD R39-R42): subjects from the evidence, vacuous ones suppressed, each
// rendered from its own numbers, then the deterministic default selection. Pure: no model call, no port.
import { defaultSelection } from "../domain/claim-informativeness.js";
import type { ClaimTemplate } from "../domain/measure/module.js";
import { registryTemplates } from "../domain/measure/registry.js";
import { claimSubjectsFrom, renderClaim, type ClaimEvidence, type LegacyClaimKind, type RenderedClaim } from "../domain/render-claim.js";
import { suppressVacuousItems, type SuppressedSubject } from "../domain/suppress-vacuous-items.js";

export interface ProfileClaim extends RenderedClaim {
  /** A fixed per-kind title. */
  name: string;
}

/** The default profile length (flat cap on published claims). */
export const MAX_SELECTED_ITEMS = 12;

export interface AssembledClaims {
  claims: ProfileClaim[];
  /** Evidence items dropped as vacuous, with the rule that dropped them. */
  suppressed: SuppressedSubject[];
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

/** The switches an operator controls that reach claim assembly. `disabledItems` and `patternsEnabled` are carried for the pattern engine (plan Phase 5): nothing reads them yet, so they change no output today. */
export interface AssembleOptions {
  maxItems?: number;
  /** CONVENTIONS_DISABLED_ITEMS: exact ids or `prefix*`. Applied at the evidence stage; `pattern:*` entries are for the pattern engine. */
  disabledItems?: readonly string[];
  /** CONVENTIONS_PATTERNS_ENABLED. */
  patternsEnabled?: boolean;
  /** Templates to render with; default the registry's. A test injects its own. */
  templates?: readonly ClaimTemplate[];
}

const REGISTRY_TEMPLATES: readonly ClaimTemplate[] = registryTemplates();

/** The fixed title of a claim kind: the built-in table, else the registered template that introduced the kind, else the kind itself. */
export function claimTitle(kind: string, templates: readonly ClaimTemplate[] = REGISTRY_TEMPLATES): string {
  return Object.hasOwn(DEFAULT_NAMES, kind) ? DEFAULT_NAMES[kind as LegacyClaimKind] : (templates.find((t) => t.kind === kind)?.title ?? kind);
}

export function assembleProfileClaims(evidence: ClaimEvidence, options: AssembleOptions = {}): AssembledClaims {
  const max = options.maxItems ?? MAX_SELECTED_ITEMS;
  const templates = options.templates ?? REGISTRY_TEMPLATES;
  const { kept, suppressed } = suppressVacuousItems(claimSubjectsFrom(evidence), { packages: evidence.packageGraph.packages, templates });
  const rendered: RenderedClaim[] = [];
  for (const s of kept) {
    const c = renderClaim(s, templates);
    if (c) rendered.push(c);
  }
  const claims = defaultSelection(rendered, max).map((c): ProfileClaim => ({ ...c, name: claimTitle(c.kind, templates) }));
  return { claims, suppressed };
}

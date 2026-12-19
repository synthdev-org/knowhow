// Composes the system-rendered claims (PRD R39-R42): subjects from the evidence, vacuous ones suppressed, each
// rendered from its own numbers, then the deterministic default selection. Pure: no model call, no port.
import { defaultSelection } from "../domain/claim-informativeness.js";
import { claimSubjectsFrom, renderClaim, type ClaimEvidence, type ClaimKind, type RenderedClaim } from "../domain/render-claim.js";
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

export const DEFAULT_NAMES: Record<ClaimKind, string> = {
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

export function assembleProfileClaims(evidence: ClaimEvidence, options: { maxItems?: number } = {}): AssembledClaims {
  const max = options.maxItems ?? MAX_SELECTED_ITEMS;
  const { kept, suppressed } = suppressVacuousItems(claimSubjectsFrom(evidence), { packages: evidence.packageGraph.packages });
  const rendered: RenderedClaim[] = [];
  for (const s of kept) {
    const c = renderClaim(s);
    if (c) rendered.push(c);
  }
  const claims = defaultSelection(rendered, max).map((c): ProfileClaim => ({ ...c, name: DEFAULT_NAMES[c.kind] }));
  return { claims, suppressed };
}

// Composes the system-rendered claims (PRD R39-R42): subjects from the evidence, vacuous ones suppressed, each
// rendered from its own numbers, then the model's selection (name + gloss only, guarded) or the deterministic
// default. Pure: no model call, no port. The caller supplies a selection later; nothing here asks for one.
import { defaultSelection, rankClaims } from "../domain/claim-informativeness.js";
import { citedIdentifiers, guardModelText, MAX_SELECTED_ITEMS, type ConventionSelection, type GuardReason } from "../domain/convention-selection.js";
import { claimSubjectsFrom, renderClaim, type ClaimEvidence, type ClaimKind, type RenderedClaim } from "../domain/render-claim.js";
import { suppressVacuousItems, type SuppressedSubject } from "../domain/suppress-vacuous-items.js";

export interface ProfileClaim extends RenderedClaim {
  /** Model-written (guarded) for a selected item; a fixed per-kind title for the default selection. */
  name: string;
  howToFollow?: string;
  textSource: "model" | "default";
}

export interface RejectedSelection {
  itemId: string;
  reason: GuardReason | "unknown_item" | "suppressed_item" | "duplicate_item" | "over_limit";
  message: string;
}

export interface AssembledClaims {
  claims: ProfileClaim[];
  /** Evidence items dropped as vacuous, with the rule that dropped them. */
  suppressed: SuppressedSubject[];
  /** Selection entries refused; the item then has no claim (it is never half-published). */
  rejected: RejectedSelection[];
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
  hypothesis: "Measured relation",
};

export function assembleProfileClaims(evidence: ClaimEvidence, selection?: ConventionSelection, options: { maxItems?: number } = {}): AssembledClaims {
  const max = options.maxItems ?? MAX_SELECTED_ITEMS;
  const { kept, suppressed } = suppressVacuousItems(claimSubjectsFrom(evidence), { packages: evidence.packageGraph.packages });
  const rendered = new Map<string, RenderedClaim>();
  for (const s of kept) {
    const c = renderClaim(s);
    if (c) rendered.set(c.evidenceItemId, c);
  }
  const suppressedIds = new Set(suppressed.map((s) => s.id));
  const claims: ProfileClaim[] = [];
  const rejected: RejectedSelection[] = [];

  if (!selection) {
    for (const c of defaultSelection([...rendered.values()], max)) claims.push({ ...c, name: DEFAULT_NAMES[c.kind], textSource: "default" });
    return { claims, suppressed, rejected };
  }
  const seen = new Set<string>();
  for (const entry of selection.items) {
    const reject = (reason: RejectedSelection["reason"], message: string): void => void rejected.push({ itemId: entry.itemId, reason, message });
    const c = rendered.get(entry.itemId);
    if (seen.has(entry.itemId)) reject("duplicate_item", "item selected twice");
    else if (!c) suppressedIds.has(entry.itemId) ? reject("suppressed_item", "item is vacuous for this repository") : reject("unknown_item", "item is not in the evidence");
    else if (claims.length >= max) reject("over_limit", `more than ${max} items selected`);
    else {
      const allowed = citedIdentifiers(c);
      const bad = [guardModelText(entry.name, "name", allowed), guardModelText(entry.howToFollow, "howToFollow", allowed)].find((g) => !g.ok);
      if (bad && !bad.ok) reject(bad.reason, bad.message);
      else claims.push({ ...c, name: entry.name, howToFollow: entry.howToFollow, textSource: "model" });
    }
    seen.add(entry.itemId);
  }
  // Selection order is the model's; the published order is the system's ranking, so it never depends on the model.
  const order = new Map(rankClaims([...rendered.values()]).map((c, i) => [c.id, i] as const));
  claims.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
  return { claims, suppressed, rejected };
}

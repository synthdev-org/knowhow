import type { CallSite } from "./call-site.js";

// Owned by llm-usage/domain (spec-llm-observability.md "Ports"), consumed by
// `llm-provider/`'s public `ChatModel.generateJSON(prompt, context, opts?)`
// and set by `enrichment/`'s single implementation. Plain DTO (architecture
// rule 10) — carries attribution only, never changes generation behavior.
//
// Naming convention (normative, spec-tenancy.md "Port", carried through by
// spec-llm-observability.md): `tenantId` (lowercase `d`) on this named DTO's
// field — this is the RESOLVED erratum from plan-seams.md seam 6 /
// plan-phase-1.md seam-issue 6 (earlier drafts had capital-ID `tenantID`
// here; corrected to match the tenantId-on-named-DTOs convention everywhere
// else). Do not "fix" this back to capital ID when copying the shape.
export interface LlmCallContext {
  tenantId: string;
  callSite: CallSite;
}

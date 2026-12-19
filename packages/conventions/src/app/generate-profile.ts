// GenerateProfile: the side-effect-free PREVIEW of the deterministic profile (`conventions-run --dry-run`; PRD R4, R21, D2
// amendment). It reads a container's evidence through BuildDeterministicEvidence (indexing's read ports), renders the
// system-written claims and returns them. It writes nothing: no lease, no baseline, no document. A real manual run is
// RunConventions' manual path (lease, baseline, the same gates), never this class, so a manual publish can never overlap a
// scheduled one. There is NO model call in this path, so R17 (effective policy before an LLM call) is vacuous here.
//
// Gates (R20 as applicable): `enabled` (CONVENTIONS_ENABLED) and the tenant allowlist (CONVENTIONS_TENANT_IDS) apply to the
// preview too (it reads the code and prints it, which must not happen for an off tenant). A skipped container is reported.
import type { CodeContainerReader, CodeContainerScope } from "@knowhow/indexing";

import type { StructuredLog } from "../domain/ports.js";
import { renderProfile, type RenderedProfile } from "../domain/render-profile.js";
import { assembleProfileClaims, type AssembleOptions } from "./assemble-profile-claims.js";
import type { EvidenceBundle } from "./build-deterministic-evidence.js";

export interface GenerateProfileDeps {
  evidence: { execute(scope: CodeContainerScope): Promise<EvidenceBundle> };
  reader: Pick<CodeContainerReader, "listContainers">;
  log: StructuredLog;
  /** CONVENTIONS_ENABLED */
  enabled: boolean;
  /** CONVENTIONS_TENANT_IDS */
  tenantIds: readonly string[];
  /** CONVENTIONS_DISABLED_ITEMS / CONVENTIONS_PATTERNS_ENABLED, handed to claim assembly. */
  claimOptions?: Pick<AssembleOptions, "disabledItems" | "patternsEnabled">;
}

export interface GenerateProfileInput {
  tenantId: string;
  /** One container; absent = every container of the tenant. */
  container?: { repo: string; branch: string };
  /** Operator-supplied path regexes applied inside the reader's SQL (R18), on top of the built-in sensitive-name rules. */
  excludePathRegexes?: readonly string[];
}

export type GenerateOutcome = "skipped_disabled" | "skipped_not_allowlisted" | "dry_run" | "failed";

export interface GenerateContainerResult {
  repo: string;
  branch: string;
  outcome: GenerateOutcome;
  /** Error class name only, never a message (it could carry content). */
  error?: string;
  profile?: RenderedProfile;
  claims?: number;
}

export class GenerateProfile {
  constructor(private readonly deps: GenerateProfileDeps) {}

  async execute(input: GenerateProfileInput): Promise<GenerateContainerResult[]> {
    const { deps } = this;
    const { tenantId } = input;
    const gate: GenerateOutcome | null = !deps.enabled ? "skipped_disabled" : !deps.tenantIds.includes(tenantId) ? "skipped_not_allowlisted" : null;
    const containers = input.container ? [input.container] : await deps.reader.listContainers(tenantId);
    const results: GenerateContainerResult[] = [];
    for (const { repo, branch } of [...containers].sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.branch < b.branch ? -1 : 1))) {
      const done = (r: Omit<GenerateContainerResult, "repo" | "branch">): void => {
        deps.log.event("conventions.generate", { tenantId, repo, branch, outcome: r.outcome, ...(r.error ? { error: r.error } : {}), ...(r.claims !== undefined ? { claims: r.claims } : {}) });
        results.push({ repo, branch, ...r });
      };
      if (gate) {
        done({ outcome: gate });
        continue;
      }
      try {
        const scope: CodeContainerScope = { tenantId, repo, branch, excludePathRegexes: input.excludePathRegexes ?? [] };
        const evidence = await deps.evidence.execute(scope);
        const { claims, patternSection } = assembleProfileClaims(evidence, deps.claimOptions);
        done({ outcome: "dry_run", profile: renderProfile(repo, branch, evidence, claims, patternSection), claims: claims.length });
      } catch (error) {
        // One container's failure never stops the rest; nothing was written either way.
        done({ outcome: "failed", error: error instanceof Error ? error.name : "unknown" });
      }
    }
    return results;
  }
}

// Composition-root adapters for plan-project-onboarding.md Phase 4. indexing/ and projects/ never import each other; these
// two one-liners are the only place their ports meet. Wired unconditionally (not gated on PROJECTS_ENABLED).

import type { ContainerIndexingPolicyAdmin, ProjectPolicyLookup } from "@knowhow/indexing";
import type { ContainerPolicyClearer, ProjectPolicyReader } from "@knowhow/projects";

/** projects/'s read port -> indexing/'s consumer-owned lookup. */
export function toProjectPolicyLookup(reader: ProjectPolicyReader): ProjectPolicyLookup {
  return {
    lookup: (tenantId, source, containerKey) => reader.policyForContainer(tenantId, source, containerKey),
    llmOffContainers: (tenantId) => reader.llmOffContainers(tenantId),
    llmOnContainers: (tenantId) => reader.llmOnContainers(tenantId),
  };
}

/** indexing/'s container-policy admin -> projects/'s "clear the stale override" port. */
export function toContainerPolicyClearer(admin: Pick<ContainerIndexingPolicyAdmin, "delete" | "restamp">): ContainerPolicyClearer {
  return {
    clear: async (tenantId, source, containerKey, options) => {
      await admin.delete(tenantId, source, containerKey, options);
    },
    restamp: async (tenantId, source, containerKey) => {
      await admin.restamp(tenantId, source, containerKey);
    },
  };
}

/** Source types a project can own today (spec-projects.md D3: `code` only). Phase 8 MUST add each new type here, or its project-owned containers would not fail closed. */
export const PROJECT_CAPABLE_SOURCES: ReadonlySet<string> = new Set(["code"]);

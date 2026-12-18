// Adds the PROJECT tier (plan-project-onboarding.md Phase 4) in front of the container-policy resolver. Always wired
// when the projects module exists, independent of PROJECTS_ENABLED (read-only: the flag gates writes/UI/runtime only), so
// turning the flag off can never drop the tier and let a project-owned container fall back to an LLM-on default.

import { normalizeContainerKey } from "../domain/container-indexing-policy.js";
import type { ContainerIndexingPolicyResolver, ProjectPolicyLookup } from "../domain/ports.js";

export interface ProjectAwarePolicyResolverDeps {
  readonly base: ContainerIndexingPolicyResolver;
  readonly lookup: ProjectPolicyLookup;
  /** Source types a project can own (today: "code"). A lookup failure fails closed only for these. */
  readonly projectSources: ReadonlySet<string>;
  /** `projects_policy_lookup_failures_total` hook; a throw is swallowed. */
  readonly onLookupFailure?: () => void;
}

export class ProjectAwarePolicyResolver implements ContainerIndexingPolicyResolver {
  constructor(private readonly deps: ProjectAwarePolicyResolverDeps) {}

  resolve: ContainerIndexingPolicyResolver["resolve"] = async (req) => {
    const key = normalizeContainerKey(req.containerKey);
    // A key-less document or a source type no project can own has no project tier: nothing to look up.
    if (key === undefined || !this.deps.projectSources.has(req.source)) return this.deps.base.resolve(req);
    try {
      const project = await this.deps.lookup.lookup(req.tenantId, req.source, key);
      return this.deps.base.resolve(project === null ? req : { ...req, project });
    } catch (error) {
      try {
        this.deps.onLookupFailure?.();
      } catch {
        // telemetry must never change the outcome
      }
      // Fail closed: a project might own this container, so never fall back to the (possibly LLM-on) default.
      // resolveIndexingPolicy turns this throw into the all-LLM-off policy.
      throw error;
    }
  };
}

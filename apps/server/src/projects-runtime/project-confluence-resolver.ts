// Confluence credential resolution for DB-created sources (Phase 8C); same contract as `ProjectSlackResolver`: only an
// ACTIVE `confluence` source of the request's tenant whose key matches (Confluence space keys are case-insensitive, so
// the canonical form) resolves (R15); the token is opened per call (D9); an unreadable secret rejects with a fixed
// message. The result is `restricted`, so the connector sends it through the guarded fetch only.

import type { ConfluenceInstanceResolver, ResolvedConfluenceContainer } from "@knowhow/connectors-confluence";
import type { ProjectSource, SourceCredentialOpener } from "@knowhow/projects";

import { canonicalContainerKey } from "./composite-instance-source.js";

export interface ProjectConfluenceResolverDeps {
  readonly activeSources: () => Promise<readonly ProjectSource[]>;
  readonly opener: SourceCredentialOpener;
}

export class ProjectConfluenceResolver implements ConfluenceInstanceResolver {
  constructor(private readonly deps: ProjectConfluenceResolverDeps) {}

  async resolve(tenantId: string, containerKey: string): Promise<ResolvedConfluenceContainer | undefined> {
    const wanted = canonicalContainerKey("confluence", containerKey);
    const source = (await this.deps.activeSources()).find((s) => s.source === "confluence" && s.tenantId === tenantId && canonicalContainerKey("confluence", s.containerKey) === wanted);
    if (!source) return undefined;
    const { baseUrl, email, mode } = source.config;
    // A stored row that is not shaped as the descriptor writes it is treated as unconfigured (permanent), never fetched.
    if (typeof baseUrl !== "string" || (mode !== "space" && mode !== "page_subtree")) return undefined;
    let apiToken: string;
    try {
      apiToken = await this.deps.opener.open(source);
    } catch {
      throw new Error("the Confluence credential of this source could not be opened");
    }
    return {
      baseUrl,
      apiToken,
      ...(typeof email === "string" && email !== "" ? { email } : {}),
      container: mode === "space" ? { containerKey: source.containerKey, mode } : { containerKey: source.containerKey, mode, rootPageId: source.containerKey },
      restricted: true,
    };
  }
}

/** Env first (it wins on a collision, D8), then the project sources. */
export class CompositeConfluenceInstanceResolver implements ConfluenceInstanceResolver {
  constructor(
    private readonly env: ConfluenceInstanceResolver,
    private readonly projects: ConfluenceInstanceResolver,
  ) {}

  async resolve(tenantId: string, containerKey: string): Promise<ResolvedConfluenceContainer | undefined> {
    return (await this.env.resolve(tenantId, containerKey)) ?? this.projects.resolve(tenantId, containerKey);
  }
}

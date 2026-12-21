// Slack credential resolution for DB-created sources (Phase 8B): a channel added in the UI is fetchable on the next tick
// with no restart, and a replaced token is used by the very next fetch (the token is opened per call, never cached, D9).
// Anti-confused-deputy (R15): only an ACTIVE `slack` source whose tenant equals the request's tenant and whose key equals the
// request's container key matches; a source of another tenant with the same channel id never does. A source whose secret
// cannot be opened rejects with a fixed message (the protector has already counted it per kind); the connector reports a
// rejection as transient and never repeats its text.

import type { ResolvedSlackChannel, SlackInstanceResolver } from "@knowhow/connectors-slack";
import type { ProjectSource, SourceCredentialOpener } from "@knowhow/projects";

export interface ProjectSlackResolverDeps {
  readonly activeSources: () => Promise<readonly ProjectSource[]>;
  readonly opener: SourceCredentialOpener;
}

const GRANULARITIES = new Set(["hour", "day", "week"]);

export class ProjectSlackResolver implements SlackInstanceResolver {
  constructor(private readonly deps: ProjectSlackResolverDeps) {}

  async resolve(tenantId: string, channelKey: string): Promise<ResolvedSlackChannel | undefined> {
    const source = (await this.deps.activeSources()).find((s) => s.source === "slack" && s.tenantId === tenantId && s.containerKey === channelKey);
    if (!source) return undefined;
    let botToken: string;
    try {
      botToken = await this.deps.opener.open(source);
    } catch {
      throw new Error("the Slack credential of this source could not be opened");
    }
    const granularity = source.config.digestGranularity;
    return {
      botToken,
      ...(typeof granularity === "string" && GRANULARITIES.has(granularity) ? { digestGranularity: granularity as "hour" | "day" | "week" } : {}),
    };
  }
}

/** Env first (it wins on a collision, D8), then the project sources. */
export class CompositeSlackInstanceResolver implements SlackInstanceResolver {
  constructor(
    private readonly env: SlackInstanceResolver,
    private readonly projects: SlackInstanceResolver,
  ) {}

  async resolve(tenantId: string, channelKey: string): Promise<ResolvedSlackChannel | undefined> {
    return (await this.env.resolve(tenantId, channelKey)) ?? this.projects.resolve(tenantId, channelKey);
  }
}

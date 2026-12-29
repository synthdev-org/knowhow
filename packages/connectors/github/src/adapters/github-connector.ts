// GitHubConnector — implements connectors/runtime's `Connector` SPI
// (spec-connectors.md, task brief's per-source decisions: container =
// repository; document = issue/PR + its comments; sourceId =
// `repo#type/number`; delta = `updated_since` hi-water cursor; deletion
// events: no -> sweep; asserted_at = item's updated_at; format = markdown;
// trust default 2). Owns the GitHub REST API client and all GitHub-specific
// mapping/normalization; the runtime never imports this class directly (the
// composition root's one registration line injects it into the runtime's
// registry, keyed by source name — architecture rule 3/5).
import {
  ConnectorError,
  type Connector,
  type ConnectorDescriptor,
  type FetchRequest,
  type FetchResponse,
  type SyncEvent,
} from "@knowhow/connectors-runtime";

import { decodeCursor, encodeCursor, type GitHubCursor } from "../domain/cursor.js";
import { githubItemType, mapGitHubIssueToSourceDocument } from "../domain/map-issue.js";
import { isGitHubRepoFullName, type GitHubInstanceResolver } from "../domain/instance-resolver.js";
import { GITHUB_MAX_PAGE_SIZE, GitHubApiClient, type FetchImpl } from "./github-api-client.js";

/**
 * One configured GitHub instance (spec-connectors.md "Configuration": "An
 * instance binds one connector type to one tenant with one credential
 * set"). `containerKeys` are the repository full names
 * (`connectors.instances[].containers[].key`, e.g. `"acme/widgets"`) this
 * instance is configured to sync; resolving auth refs to an actual token
 * value is the composition root's job, not this module's — by the time this
 * shape is constructed, `apiToken` is already the resolved secret.
 */
export interface GitHubInstanceConfig {
  readonly connectorInstance: string;
  readonly tenantId: string;
  /** `"https://api.github.com"` for github.com, or a GitHub Enterprise
   *  Server API base URL — never defaulted here (same pattern as
   *  `ConfluenceInstanceConfig.baseUrl`); the composition root supplies it. */
  readonly baseUrl: string;
  readonly apiToken: string;
  readonly containerKeys: readonly string[];
}

/**
 * JUDGMENT CALL (documented in this stage's final report, same reasoning as
 * `ConfluenceConnector`'s own doc comment): the runtime's `ConnectorRegistry`
 * is keyed by SOURCE NAME only, and the frozen `FetchRequest` carries no
 * `connectorInstance` field to disambiguate which configured instance (and
 * therefore which base URL/credential) a request belongs to when a source
 * has more than one instance. Rather than widen the frozen SPI for this,
 * `GitHubConnector` is constructed with the FULL list of configured GitHub
 * instances and resolves `(tenantId, containerKey) -> instance` itself at
 * construction time. `containerKey` uniqueness is enforced PER TENANT across
 * all instances of this source (constructor throws on a collision), same as
 * confluence.
 */
export class GitHubConnector implements Connector {
  readonly descriptor: ConnectorDescriptor = {
    source: "github",
    supportsIncremental: true,
    // GitHub's issues API never reports removals directly — a closed
    // issue/PR stays enumerable (`state=all` keeps it in the live set), and
    // outright deletion is rare and unsignaled by this endpoint. The
    // whole-source sweep, built by the kernel, is the sole deletion
    // mechanism (spec-connectors.md "Deletion events: no -> sweep").
    supportsDeletionEvents: false,
    containerNoun: "repository",
  };

  private readonly resolver: GitHubInstanceResolver;

  /** An array is the env form (wrapped in a static resolver, duplicate check kept); a resolver is the project form. */
  constructor(
    instances: GitHubInstanceResolver | readonly GitHubInstanceConfig[],
    private readonly fetchImpl?: FetchImpl,
  ) {
    this.resolver = Array.isArray(instances) ? staticGitHubInstanceResolver(instances as readonly GitHubInstanceConfig[]) : (instances as GitHubInstanceResolver);
  }

  fetchChanges(req: FetchRequest): Promise<FetchResponse> {
    return this.fetch(req, { includeSince: true });
  }

  fetchAll(req: FetchRequest): Promise<FetchResponse> {
    return this.fetch(req, { includeSince: false });
  }

  private async fetch(req: FetchRequest, opts: { readonly includeSince: boolean }): Promise<FetchResponse> {
    if (!isGitHubRepoFullName(req.containerKey)) {
      throw new ConnectorError("permanent", `GitHubConnector: "${req.containerKey}" is not an owner/repo name`);
    }
    const resolved = await this.resolveInstance(req);
    const client = new GitHubApiClient(resolved.baseUrl, resolved.apiToken, this.fetchImpl);

    const cursor = decodeCursor(req.cursor);
    const perPage = Math.min(req.limit, GITHUB_MAX_PAGE_SIZE);
    const { issues, hasMore } = await client.listIssuesPage(req.containerKey, {
      since: opts.includeSince ? cursor.since : null,
      page: cursor.page,
      perPage,
    });

    const { events, maxSeenIso } = await collectEvents(client, req.containerKey, issues, cursor.since, opts.includeSince);

    const nextCursor: GitHubCursor = hasMore ? { since: cursor.since, page: cursor.page + 1 } : { since: maxSeenIso, page: 1 };

    return { events, cursor: encodeCursor(nextCursor), hasMore };
  }
  private async resolveInstance(req: FetchRequest) {
    let resolved;
    try {
      resolved = await this.resolver.resolve(req.tenantId, req.containerKey);
    } catch {
      // Fixed text: a resolver failure's own message is never trusted to be free of credential detail.
      throw new ConnectorError("transient", `GitHubConnector: credential for repository "${req.containerKey}" could not be resolved`);
    }
    if (!resolved) {
      throw new ConnectorError(
        "permanent",
        `GitHubConnector: no configured instance for tenant "${req.tenantId}" repository "${req.containerKey}"`,
      );
    }
    return resolved;
  }
}

async function upsertEventFor(client: GitHubApiClient, containerKey: string, issue: Parameters<typeof githubItemType>[0]): Promise<SyncEvent> {
  // Comments are fetched only when the issue reports having any.
  const comments = issue.comments > 0 ? await client.listComments(containerKey, issue.number) : [];
  // Review comments/verdicts only exist on pull requests; a plain issue skips both requests.
  const [reviewComments, reviews] =
    githubItemType(issue) === "pull"
      ? await Promise.all([client.listReviewComments(containerKey, issue.number), client.listReviews(containerKey, issue.number)])
      : [[], []];
  return { type: "upsert", document: mapGitHubIssueToSourceDocument(issue, comments, containerKey, reviewComments, reviews) };
}

function indexKey(tenantId: string, containerKey: string): string {
  return `${tenantId} ${containerKey}`;
}

/** The env form: `(tenant, repository) -> instance` fixed at construction; a repository on two instances of one tenant is a config error. */
export function staticGitHubInstanceResolver(instances: readonly GitHubInstanceConfig[]): GitHubInstanceResolver {
  const index = new Map<string, GitHubInstanceConfig>();
  for (const config of instances) {
    for (const containerKey of config.containerKeys) {
      const key = indexKey(config.tenantId, containerKey);
      const existing = index.get(key);
      if (existing) {
        throw new Error(
          `GitHubConnector: repository "${containerKey}" for tenant "${config.tenantId}" is configured on both ` +
            `instance "${existing.connectorInstance}" and "${config.connectorInstance}" — a container key ` +
            "must be unique per tenant for this source (FetchRequest carries no connectorInstance to disambiguate further).",
        );
      }
      index.set(key, config);
    }
  }
  return {
    resolve: async (tenantId, repoFullName) => {
      const found = index.get(indexKey(tenantId, repoFullName));
      return found ? { baseUrl: found.baseUrl, apiToken: found.apiToken } : undefined;
    },
  };
}

/** Maps a page of issues to upsert events; returns the hi-water `updated_at` the final page advances `since` to. */
async function collectEvents(
  client: GitHubApiClient,
  containerKey: string,
  issues: Awaited<ReturnType<GitHubApiClient["listIssuesPage"]>>["issues"],
  since: string | null,
  includeSince: boolean,
): Promise<{ readonly events: SyncEvent[]; readonly maxSeenIso: string | null }> {
  const events: SyncEvent[] = [];
  let maxSeenIso = since;
  for (const issue of issues) {
    // GitHub's `since` filter is INCLUSIVE (>=) in practice, so skip the issue that produced the persisted
    // hi-water mark; otherwise it is re-fetched and re-upserted on every incremental tick. `fetchAll` applies
    // no `since`, so it needs no filter.
    if (includeSince && since !== null && issue.updated_at <= since) continue;
    events.push(await upsertEventFor(client, containerKey, issue));
    if (maxSeenIso === null || issue.updated_at > maxSeenIso) maxSeenIso = issue.updated_at;
  }
  return { events, maxSeenIso };
}

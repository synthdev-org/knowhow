// CodeContainerResolver: per-call lookup of one configured container, owned by
// the connector (rule 3) so config can come from env today and a database
// later. Plain DTOs only (rule 10). `resolve` may reject; the connector
// reports that as a transient ConnectorError.

/**
 * One configured repository+branch container (spec-connectors.md's
 * "Container: repository+branch"). `key` is the config-declared identifier
 * the SPI's `FetchRequest.containerKey` carries; `repo` is the logical repo
 * name used to build the fixed `repo:branch:path` `sourceId` scheme (kept
 * distinct from `key` since a config key is free-form config-author
 * choice, while `repo` is what ends up embedded in every document's
 * identity — the two may coincide, but nothing requires it). `repoPath` is
 * a local filesystem path to an already-cloned/available git
 * working-tree — cloning/mirroring a remote repository onto disk is
 * ops/deployment tooling, out of this connector's scope (it only reads a
 * repository that's already there).
 */
export interface CodeContainerConfig {
  readonly key: string;
  readonly repo: string;
  readonly repoPath: string;
  readonly branch: string;
  /**
   * Glob pattern arrays evaluated against each candidate file's
   * repository-relative path (spec-connectors.md's Amended "Configuration"
   * note; `path-filter.ts`'s `shouldSkipPath`) — both optional, no
   * instance-level default. Omitted means no filtering at all, byte-for-byte
   * today's behavior; when both are omitted this connector indexes exactly
   * as it did before this field existed.
   */
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  /** Set `false` to turn off the built-in never-index patterns (default-exclude.ts). */
  readonly defaultExcludes?: boolean;
}

/**
 * One configured code instance (spec-connectors.md "Configuration": "An
 * instance binds one connector type to one tenant with one credential
 * set"). Unlike confluence/slack/github, a local git repository carries no
 * credential of its own to bake into a per-instance HTTP client — a single
 * shared `GitCli` (real by default, injectable for tests) serves every
 * configured container.
 */
export interface CodeInstanceConfig {
  readonly connectorInstance: string;
  readonly tenantId: string;
  readonly containers: readonly CodeContainerConfig[];
}

export interface CodeContainerResolver {
  resolve(tenantId: string, containerKey: string): Promise<CodeContainerConfig | undefined>;
}

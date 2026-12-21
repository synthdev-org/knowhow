// Config namespace: CONNECTORS_* (docs/plans/plan-phase-0.md §D3; architecture
// rule 13), nested per source-plugin-module: CONNECTORS_CONFLUENCE_*,
// CONNECTORS_SLACK_*, CONNECTORS_GITHUB_*, CONNECTORS_CODE_*,
// CONNECTORS_NOTION_*, plus
// CONNECTORS_RUNTIME_* for the one connectors/runtime/-owned knob (the
// scheduler tick interval) — all loaded from this one file because they
// share the top-level CONNECTORS_* namespace root, but each nested block
// reads only its own source's vars (connectors/confluence's block must never
// read a slack/github/code var and vice versa).
//
// COMPOSITION-ROOT WIRING STAGE (docs/plans/plan-phase-3.md "The
// per-container config surface"; "Cross-module wiring"): replaces the
// Phase-0 stub's single per-source `enabled` toggle with the real
// per-instance/per-container config surface spec-connectors.md's
// "Configuration" section describes, PLUS the pre-existing `enabled` flag
// (kept — see "Why `enabled` is kept" below).
//
// JUDGMENT CALL — env-var shape (flagged as an open judgment call in this
// stage's brief): the plan illustrates config as YAML; this repo's
// established convention (project CLAUDE.md: "Env vars come from Doppler
// only — no .env files") is flat environment variables, no YAML/JSON files
// checked into the repo. Resolution: represent each source's instance list
// as ONE JSON-encoded env var — `CONNECTORS_CONFLUENCE_INSTANCES`,
// `CONNECTORS_SLACK_INSTANCES`, `CONNECTORS_GITHUB_INSTANCES`,
// `CONNECTORS_CODE_INSTANCES` — each a JSON array shaped like
// spec-connectors.md's illustrative YAML, field names kept in the spec's own
// snake_case so an operator reading the spec and reading this env var see
// the same vocabulary. Parsed and validated (unknown declared source name /
// missing required per-instance defaults / a container without scopes all
// fail fast at boot, never at first sync) below.
//
// JUDGMENT CALL — `tenant_id` vs. the spec's illustrative `tenant: acme`
// (tenant KEY): this repo's actual `TenantResolver.resolve(tenantID)`
// (packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts) looks up
// `tenancy.tenant` by its `id` column (`WHERE id = $1`) — there is no
// key-to-id lookup port anywhere in this codebase. So this loader requires
// the real `tenancy.tenant.id` UUID under the field name `tenant_id`, not a
// human-readable key, deliberately diverging from the spec's illustrative
// example. Every `ConnectorInstanceConfig`/`*InstanceConfig` this file
// produces carries that UUID through unchanged.
//
// Why `enabled` is kept (not just replaced by "config present or absent"):
// it is a deliberate, independent kill-switch. A source's instances are
// still parsed/validated and its `Connector` is still constructed (so ops
// can still reach it via `TriggerFullSync`) even when `enabled` is `false` —
// only the AUTOMATIC scheduler (`RunDueSyncs`, via
// `toRuntimeInstanceConfigs`'s filtering below) skips a disabled source's
// containers. This lets an operator stage a source's config ahead of time,
// or pause automatic syncing without deleting/re-validating its config.

import type { ConfluenceInstanceConfig } from "@knowhow/connectors-confluence";
import { isValidGlobPattern, type CodeContainerConfig, type CodeInstanceConfig } from "@knowhow/connectors-code";
import type { GitHubInstanceConfig } from "@knowhow/connectors-github";
import type { NotionContainerConfig, NotionInstanceConfig } from "@knowhow/connectors-notion";
import type { SlackChannelConfig, SlackDigestGranularity, SlackInstanceConfig } from "@knowhow/connectors-slack";
import type { ConnectorInstanceConfig, ContainerScheduleConfig } from "@knowhow/connectors-runtime";
import type { ContextDefaults } from "@knowhow/indexing";

export type ConnectorSourceName = "confluence" | "slack" | "github" | "code" | "notion";
const KNOWN_SOURCES: ReadonlySet<ConnectorSourceName> = new Set(["confluence", "slack", "github", "code", "notion"]);

export type Sensitivity = ContextDefaults["sensitivity"];
export type TrustTier = ContextDefaults["trustTier"];

const SENSITIVITIES: readonly Sensitivity[] = ["public", "internal", "restricted", "confidential"];
const DIGEST_GRANULARITIES: readonly SlackDigestGranularity[] = ["day", "hour", "week"];

const DEFAULT_SYNC_INTERVAL_MS = 15 * 60_000; // 15m, spec-connectors.md's illustrative default
const DEFAULT_SWEEP_INTERVAL_MS = 24 * 3_600_000; // 24h
const DEFAULT_BACKFILL_MAX_PAGES_PER_HOUR = 60;
const DEFAULT_GITHUB_BASE_URL = "https://api.github.com";
const DEFAULT_SCHEDULER_TICK_INTERVAL_MS = 60_000; // the scheduler adapter's own poll cadence — distinct from any container's sync_interval

// -- Shared, source-agnostic parsing/validation helpers ---------------------
// (fail fast at composition-root startup — spec-connectors.md "Configuration":
// "unknown source name, missing required defaults, or a container without
// scopes fail fast at boot, not at first sync.")

function parseJsonInstanceArray(envVarName: string): Record<string, unknown>[] {
  const raw = process.env[envVarName];
  if (raw === undefined || raw.trim().length === 0) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${envVarName}: invalid JSON (${(error as Error).message})`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${envVarName}: expected a JSON array of instance configs, got ${typeof parsed}`);
  }
  return parsed as Record<string, unknown>[];
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${path}: required non-empty string`);
  }
  return value;
}

function requireDeclaredSourceMatches(value: unknown, expected: ConnectorSourceName, path: string): void {
  // Every instance MAY self-declare its `source` (mirroring spec-connectors.md's
  // illustrative `connectors.instances[].source` field) purely as a
  // cross-check: this env var is already source-scoped by name
  // (CONNECTORS_<SOURCE>_INSTANCES), so an unknown/mismatched `source` value
  // here is always an authoring mistake (e.g. a confluence block pasted into
  // the slack var) — the "unknown source name" fail-fast case.
  if (value === undefined) return;
  if (typeof value !== "string" || !KNOWN_SOURCES.has(value as ConnectorSourceName) || value !== expected) {
    throw new Error(
      `${path}: declares source "${String(value)}", which is either unknown or does not match the ` +
        `"${expected}" source this instance is configured under (CONNECTORS_${expected.toUpperCase()}_INSTANCES)`,
    );
  }
}

function requireTrustTier(value: unknown, path: string): TrustTier {
  if (value !== 1 && value !== 2 && value !== 3) {
    throw new Error(`${path}: trust_tier must be 1, 2, or 3, got ${JSON.stringify(value)}`);
  }
  return value;
}

function optionalTrustTier(value: unknown, path: string): TrustTier | undefined {
  return value === undefined ? undefined : requireTrustTier(value, path);
}

function requireSensitivity(value: unknown, path: string): Sensitivity {
  if (typeof value !== "string" || !SENSITIVITIES.includes(value as Sensitivity)) {
    throw new Error(`${path}: sensitivity must be one of ${SENSITIVITIES.join(", ")}, got ${JSON.stringify(value)}`);
  }
  return value as Sensitivity;
}

function optionalSensitivity(value: unknown, path: string): Sensitivity | undefined {
  return value === undefined ? undefined : requireSensitivity(value, path);
}

/** `code/` containers' `include`/`exclude` glob pattern arrays
 *  (spec-connectors.md's Amended "Configuration" note) — optional, no
 *  instance-level default (unlike `scopes`/`trust_tier`/`sensitivity`).
 *  Each pattern is validated eagerly under picomatch here (via
 *  `@knowhow/connectors-code`'s `isValidGlobPattern`, keeping the picomatch
 *  dependency itself encapsulated in that module — architecture rule 14):
 *  an invalid glob is a config error, failing fast at boot rather than at
 *  first sync, same convention as `scopes`/`root_page_id` above. */
function optionalGlobPatterns(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((s) => typeof s === "string" && s.length > 0)) {
    throw new Error(`${path}: must be an array of non-empty glob pattern strings, got ${JSON.stringify(value)}`);
  }
  for (const pattern of value as string[]) {
    if (!isValidGlobPattern(pattern)) {
      throw new Error(`${path}: invalid glob pattern ${JSON.stringify(pattern)}`);
    }
  }
  return value as string[];
}

function optionalBoolean(value: unknown, path: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${path}: must be a boolean, got ${JSON.stringify(value)}`);
  return value;
}

function requireScopes(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every((s) => typeof s === "string" && s.length > 0)) {
    throw new Error(`${path}: scopes must be a non-empty array of strings (a container without scopes is a config error)`);
  }
  return value as string[];
}

const CONFLUENCE_CONTAINER_MODES = ["space", "page_subtree"] as const;
type ConfluenceContainerMode = (typeof CONFLUENCE_CONTAINER_MODES)[number];

/** Defaults to `'space'` when absent — the Rollout NFR's "existing deploy
 *  configs behave byte-for-byte identically after this ships" requirement. */
function resolveConfluenceContainerMode(value: unknown, path: string): ConfluenceContainerMode {
  if (value === undefined) return "space";
  if (typeof value !== "string" || !CONFLUENCE_CONTAINER_MODES.includes(value as ConfluenceContainerMode)) {
    throw new Error(`${path}: mode must be one of ${CONFLUENCE_CONTAINER_MODES.join(", ")}, got ${JSON.stringify(value)}`);
  }
  return value as ConfluenceContainerMode;
}

function optionalDigestGranularity(value: unknown, path: string): SlackDigestGranularity | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !DIGEST_GRANULARITIES.includes(value as SlackDigestGranularity)) {
    throw new Error(`${path}: digest_granularity must be one of ${DIGEST_GRANULARITIES.join(", ")}, got ${JSON.stringify(value)}`);
  }
  return value as SlackDigestGranularity;
}

const DURATION_UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function parseDurationMs(value: unknown, path: string, fallbackMs: number): number {
  if (value === undefined) return fallbackMs;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string") {
    const match = /^(\d+)(ms|s|m|h|d)$/.exec(value.trim());
    if (match) {
      const [, amount, unit] = match;
      return Number(amount) * DURATION_UNIT_MS[unit!]!;
    }
  }
  throw new Error(`${path}: expected a duration like "15m"/"24h" or a positive number of milliseconds, got ${JSON.stringify(value)}`);
}

function parseBackfillMaxPagesPerHour(value: unknown, path: string): number {
  if (value === undefined) return DEFAULT_BACKFILL_MAX_PAGES_PER_HOUR;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${path}: backfill_max_pages_per_hour must be a positive number, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Resolves an `env:VAR_NAME` secret reference (spec-connectors.md's
 *  `api_token_ref: env:ACME_CONFLUENCE_TOKEN` — "a reference, never a
 *  literal secret"). Fails fast if the referenced env var is unset, or if
 *  the value isn't in the `env:` form at all (a literal secret checked
 *  straight into config is exactly what this format exists to prevent). */
function resolveAuthRef(value: unknown, path: string): string {
  const ref = requireString(value, path);
  const prefix = "env:";
  if (!ref.startsWith(prefix)) {
    throw new Error(`${path}: must reference a secret as "env:VAR_NAME", never a literal value`);
  }
  const envVarName = ref.slice(prefix.length);
  const resolved = process.env[envVarName];
  if (resolved === undefined || resolved.length === 0) {
    throw new Error(`${path}: references env var "${envVarName}", which is not set`);
  }
  return resolved;
}

// -- Validated, per-source shapes --------------------------------------------

export interface ValidatedContainerBase {
  readonly containerKey: string;
  readonly scopes: readonly string[];
  readonly trustTier: TrustTier;
  readonly sensitivity: Sensitivity;
}

/** The instance-level `defaults.trust_tier`/`defaults.sensitivity` a
 *  container falls back to when it doesn't override them (see
 *  `resolveContainer`) — kept on the validated instance itself (not just
 *  consumed transiently during parsing) because `toRuntimeInstanceConfigs`
 *  also needs it verbatim to build `ConnectorInstanceConfig.defaultContextDefaults`. */
export interface ValidatedInstanceDefaults {
  readonly trustTier: TrustTier;
  readonly sensitivity: Sensitivity;
}

/** A Confluence container's selection mode (spec-manage-confluence-index.md
 *  Decision 1): `'space'` (today's only mode — index every current page in
 *  the named space) or `'page_subtree'` (a page and its descendants,
 *  requiring `rootPageId`). Mirrors `ValidatedSlackContainer`'s established
 *  precedent for a source-specific per-container extension of
 *  `ValidatedContainerBase`. */
export interface ValidatedConfluenceContainer extends ValidatedContainerBase {
  readonly mode: "space" | "page_subtree";
  readonly rootPageId?: string;
}

export interface ValidatedConfluenceInstance extends ValidatedInstanceDefaults {
  readonly connectorInstance: string;
  readonly tenantId: string;
  readonly baseUrl: string;
  readonly apiToken: string;
  /** Optional — set for Atlassian Cloud instances to switch the connector
   *  to Basic auth (see ConfluenceApiClient's doc comment); a Data
   *  Center/Server instance omits it and keeps the existing Bearer PAT
   *  behavior unchanged. */
  readonly email?: string;
  readonly syncIntervalMs: number;
  readonly sweepIntervalMs: number;
  readonly backfillMaxPagesPerHour: number;
  readonly containers: readonly ValidatedConfluenceContainer[];
}

export interface ValidatedGitHubInstance extends ValidatedInstanceDefaults {
  readonly connectorInstance: string;
  readonly tenantId: string;
  readonly baseUrl: string;
  readonly apiToken: string;
  readonly syncIntervalMs: number;
  readonly sweepIntervalMs: number;
  readonly backfillMaxPagesPerHour: number;
  readonly containers: readonly ValidatedContainerBase[];
}

export interface ValidatedSlackContainer extends ValidatedContainerBase {
  readonly digestGranularity?: SlackDigestGranularity;
}

export interface ValidatedSlackInstance extends ValidatedInstanceDefaults {
  readonly connectorInstance: string;
  readonly tenantId: string;
  readonly botToken: string;
  readonly digestGranularity?: SlackDigestGranularity;
  readonly syncIntervalMs: number;
  readonly sweepIntervalMs: number;
  readonly backfillMaxPagesPerHour: number;
  readonly containers: readonly ValidatedSlackContainer[];
}

export interface ValidatedCodeContainer extends ValidatedContainerBase {
  readonly repo: string;
  readonly repoPath: string;
  readonly branch: string;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly defaultExcludes?: boolean;
}

export interface ValidatedCodeInstance extends ValidatedInstanceDefaults {
  readonly connectorInstance: string;
  readonly tenantId: string;
  readonly syncIntervalMs: number;
  readonly sweepIntervalMs: number;
  readonly backfillMaxPagesPerHour: number;
  readonly containers: readonly ValidatedCodeContainer[];
}

export interface ValidatedNotionContainer extends ValidatedContainerBase {
  readonly rootId: string;
  readonly rootType: NotionContainerConfig["rootType"];
}

export interface ValidatedNotionInstance extends ValidatedInstanceDefaults {
  readonly connectorInstance: string;
  readonly tenantId: string;
  readonly apiToken: string;
  readonly syncIntervalMs: number;
  readonly sweepIntervalMs: number;
  readonly backfillMaxPagesPerHour: number;
  readonly containers: readonly ValidatedNotionContainer[];
}

export interface ConnectorSourceConfig<TInstance> {
  readonly enabled: boolean;
  readonly instances: readonly TInstance[];
}

export interface ConnectorsConfig {
  confluence: ConnectorSourceConfig<ValidatedConfluenceInstance>;
  slack: ConnectorSourceConfig<ValidatedSlackInstance>;
  github: ConnectorSourceConfig<ValidatedGitHubInstance>;
  code: ConnectorSourceConfig<ValidatedCodeInstance>;
  notion: ConnectorSourceConfig<ValidatedNotionInstance>;
  /** connectors/runtime/'s own knob — not a per-source plugin config, but
   *  loaded here alongside them since they share the CONNECTORS_* root. */
  runtime: {
    schedulerTickIntervalMs: number;
  };
}

// -- Per-source parsers -------------------------------------------------------

/** `trust_tier`/`sensitivity` are optional PER CONTAINER (falling back to the
 *  instance's own required defaults) but `scopes` has no instance-level
 *  fallback at all — every container must declare it explicitly
 *  (spec-connectors.md "Required per container"). This resolves the
 *  optional per-container fields against the instance defaults right away,
 *  rather than carrying `undefined` further, since every other stage this
 *  file hands data to expects the type-level guarantee to already hold. */
function resolveContainer(
  raw: Record<string, unknown>,
  index: number,
  envVarName: string,
  instanceDefaults: { trustTier: TrustTier; sensitivity: Sensitivity },
): ValidatedContainerBase {
  const path = `${envVarName}[?].containers[${index}]`;
  return {
    containerKey: requireString(raw.key, `${path}.key`),
    scopes: requireScopes(raw.scopes, `${path}.scopes`),
    trustTier: optionalTrustTier(raw.trust_tier, `${path}.trust_tier`) ?? instanceDefaults.trustTier,
    sensitivity: optionalSensitivity(raw.sensitivity, `${path}.sensitivity`) ?? instanceDefaults.sensitivity,
  };
}

function requireInstanceDefaults(raw: Record<string, unknown>, path: string): { trustTier: TrustTier; sensitivity: Sensitivity } {
  const defaults = (raw.defaults ?? {}) as Record<string, unknown>;
  return {
    trustTier: requireTrustTier(defaults.trust_tier, `${path}.defaults.trust_tier`),
    sensitivity: requireSensitivity(defaults.sensitivity, `${path}.defaults.sensitivity`),
  };
}

function requireContainers(raw: Record<string, unknown>, path: string): Record<string, unknown>[] {
  if (!Array.isArray(raw.containers) || raw.containers.length === 0) {
    throw new Error(`${path}.containers: required non-empty array`);
  }
  return raw.containers as Record<string, unknown>[];
}

const CONFLUENCE_ENV_VAR = "CONNECTORS_CONFLUENCE_INSTANCES";

function parseConfluenceInstances(): ValidatedConfluenceInstance[] {
  return parseJsonInstanceArray(CONFLUENCE_ENV_VAR).map((raw, i) => {
    const path = `${CONFLUENCE_ENV_VAR}[${i}]`;
    requireDeclaredSourceMatches(raw.source, "confluence", `${path}.source`);
    const connectorInstance = requireString(raw.key, `${path}.key`);
    const tenantId = requireString(raw.tenant_id, `${path}.tenant_id`);
    const auth = (raw.auth ?? {}) as Record<string, unknown>;
    const instanceDefaults = requireInstanceDefaults(raw, path);
    const defaults = (raw.defaults ?? {}) as Record<string, unknown>;

    return {
      connectorInstance,
      tenantId,
      ...instanceDefaults,
      baseUrl: requireString(auth.base_url, `${path}.auth.base_url`),
      apiToken: resolveAuthRef(auth.api_token_ref, `${path}.auth.api_token_ref`),
      email: auth.email === undefined ? undefined : requireString(auth.email, `${path}.auth.email`),
      syncIntervalMs: parseDurationMs(defaults.sync_interval, `${path}.defaults.sync_interval`, DEFAULT_SYNC_INTERVAL_MS),
      sweepIntervalMs: parseDurationMs(defaults.sweep_interval, `${path}.defaults.sweep_interval`, DEFAULT_SWEEP_INTERVAL_MS),
      backfillMaxPagesPerHour: parseBackfillMaxPagesPerHour(defaults.backfill_max_pages_per_hour, `${path}.defaults.backfill_max_pages_per_hour`),
      containers: requireContainers(raw, path).map((c, ci) => {
        const base = resolveContainer(c, ci, CONFLUENCE_ENV_VAR, instanceDefaults);
        const containerPath = `${CONFLUENCE_ENV_VAR}[${i}].containers[${ci}]`;
        const cr = c as Record<string, unknown>;
        const mode = resolveConfluenceContainerMode(cr.mode, `${containerPath}.mode`);
        const rootPageId = cr.root_page_id === undefined ? undefined : requireString(cr.root_page_id, `${containerPath}.root_page_id`);
        if (mode === "page_subtree" && rootPageId === undefined) {
          throw new Error(
            `${containerPath}.root_page_id: required when mode is 'page_subtree' (a page_subtree container without a root page is a config error)`,
          );
        }
        if (mode !== "page_subtree" && rootPageId !== undefined) {
          throw new Error(
            `${containerPath}.root_page_id: only valid when mode is 'page_subtree' (got mode '${mode}') — remove root_page_id or set mode to 'page_subtree'`,
          );
        }
        return { ...base, mode, rootPageId };
      }),
    };
  });
}

const GITHUB_ENV_VAR = "CONNECTORS_GITHUB_INSTANCES";

function parseGitHubInstances(): ValidatedGitHubInstance[] {
  return parseJsonInstanceArray(GITHUB_ENV_VAR).map((raw, i) => {
    const path = `${GITHUB_ENV_VAR}[${i}]`;
    requireDeclaredSourceMatches(raw.source, "github", `${path}.source`);
    const connectorInstance = requireString(raw.key, `${path}.key`);
    const tenantId = requireString(raw.tenant_id, `${path}.tenant_id`);
    const auth = (raw.auth ?? {}) as Record<string, unknown>;
    const instanceDefaults = requireInstanceDefaults(raw, path);
    const defaults = (raw.defaults ?? {}) as Record<string, unknown>;

    return {
      connectorInstance,
      tenantId,
      ...instanceDefaults,
      // Unlike confluence, github.com's API base is a sensible, universal
      // default — a config author only needs `base_url` for GitHub
      // Enterprise Server (GitHubInstanceConfig's own doc comment: "the
      // composition root supplies it").
      baseUrl: auth.base_url === undefined ? DEFAULT_GITHUB_BASE_URL : requireString(auth.base_url, `${path}.auth.base_url`),
      apiToken: resolveAuthRef(auth.api_token_ref, `${path}.auth.api_token_ref`),
      syncIntervalMs: parseDurationMs(defaults.sync_interval, `${path}.defaults.sync_interval`, DEFAULT_SYNC_INTERVAL_MS),
      sweepIntervalMs: parseDurationMs(defaults.sweep_interval, `${path}.defaults.sweep_interval`, DEFAULT_SWEEP_INTERVAL_MS),
      backfillMaxPagesPerHour: parseBackfillMaxPagesPerHour(defaults.backfill_max_pages_per_hour, `${path}.defaults.backfill_max_pages_per_hour`),
      containers: requireContainers(raw, path).map((c, ci) => resolveContainer(c, ci, GITHUB_ENV_VAR, instanceDefaults)),
    };
  });
}

const SLACK_ENV_VAR = "CONNECTORS_SLACK_INSTANCES";

function parseSlackInstances(): ValidatedSlackInstance[] {
  return parseJsonInstanceArray(SLACK_ENV_VAR).map((raw, i) => {
    const path = `${SLACK_ENV_VAR}[${i}]`;
    requireDeclaredSourceMatches(raw.source, "slack", `${path}.source`);
    const connectorInstance = requireString(raw.key, `${path}.key`);
    const tenantId = requireString(raw.tenant_id, `${path}.tenant_id`);
    const auth = (raw.auth ?? {}) as Record<string, unknown>;
    const instanceDefaults = requireInstanceDefaults(raw, path);
    const defaults = (raw.defaults ?? {}) as Record<string, unknown>;
    const instanceDigestGranularity = optionalDigestGranularity(defaults.digest_granularity, `${path}.defaults.digest_granularity`);

    return {
      connectorInstance,
      tenantId,
      ...instanceDefaults,
      botToken: resolveAuthRef(auth.bot_token_ref, `${path}.auth.bot_token_ref`),
      digestGranularity: instanceDigestGranularity,
      syncIntervalMs: parseDurationMs(defaults.sync_interval, `${path}.defaults.sync_interval`, DEFAULT_SYNC_INTERVAL_MS),
      sweepIntervalMs: parseDurationMs(defaults.sweep_interval, `${path}.defaults.sweep_interval`, DEFAULT_SWEEP_INTERVAL_MS),
      backfillMaxPagesPerHour: parseBackfillMaxPagesPerHour(defaults.backfill_max_pages_per_hour, `${path}.defaults.backfill_max_pages_per_hour`),
      containers: requireContainers(raw, path).map((c, ci) => {
        const base = resolveContainer(c, ci, SLACK_ENV_VAR, instanceDefaults);
        const containerPath = `${SLACK_ENV_VAR}[${i}].containers[${ci}]`;
        return {
          ...base,
          digestGranularity: optionalDigestGranularity((c as Record<string, unknown>).digest_granularity, `${containerPath}.digest_granularity`),
        };
      }),
    };
  });
}

const CODE_ENV_VAR = "CONNECTORS_CODE_INSTANCES";

function parseCodeInstances(): ValidatedCodeInstance[] {
  return parseJsonInstanceArray(CODE_ENV_VAR).map((raw, i) => {
    const path = `${CODE_ENV_VAR}[${i}]`;
    requireDeclaredSourceMatches(raw.source, "code", `${path}.source`);
    const connectorInstance = requireString(raw.key, `${path}.key`);
    const tenantId = requireString(raw.tenant_id, `${path}.tenant_id`);
    const instanceDefaults = requireInstanceDefaults(raw, path);
    const defaults = (raw.defaults ?? {}) as Record<string, unknown>;

    return {
      connectorInstance,
      tenantId,
      ...instanceDefaults,
      syncIntervalMs: parseDurationMs(defaults.sync_interval, `${path}.defaults.sync_interval`, DEFAULT_SYNC_INTERVAL_MS),
      sweepIntervalMs: parseDurationMs(defaults.sweep_interval, `${path}.defaults.sweep_interval`, DEFAULT_SWEEP_INTERVAL_MS),
      backfillMaxPagesPerHour: parseBackfillMaxPagesPerHour(defaults.backfill_max_pages_per_hour, `${path}.defaults.backfill_max_pages_per_hour`),
      containers: requireContainers(raw, path).map((c, ci) => {
        const base = resolveContainer(c, ci, CODE_ENV_VAR, instanceDefaults);
        const containerPath = `${CODE_ENV_VAR}[${i}].containers[${ci}]`;
        const cr = c as Record<string, unknown>;
        return {
          ...base,
          repo: requireString(cr.repo, `${containerPath}.repo`),
          repoPath: requireString(cr.repo_path, `${containerPath}.repo_path`),
          branch: requireString(cr.branch, `${containerPath}.branch`),
          include: optionalGlobPatterns(cr.include, `${containerPath}.include`),
          exclude: optionalGlobPatterns(cr.exclude, `${containerPath}.exclude`),
          defaultExcludes: optionalBoolean(cr.default_excludes, `${containerPath}.default_excludes`),
        };
      }),
    };
  });
}

const NOTION_ENV_VAR = "CONNECTORS_NOTION_INSTANCES";

function requireRootType(value: unknown, path: string): NotionContainerConfig["rootType"] {
  if (value !== "page" && value !== "data_source") {
    throw new Error(`${path}: must be "page" or "data_source", got ${JSON.stringify(value)}`);
  }
  return value;
}

function parseNotionInstances(): ValidatedNotionInstance[] {
  // Only an identical root is detectable here; a root nested inside another is the operator's to avoid.
  const roots = new Set<string>();
  return parseJsonInstanceArray(NOTION_ENV_VAR).map((raw, i) => {
    const path = `${NOTION_ENV_VAR}[${i}]`;
    requireDeclaredSourceMatches(raw.source, "notion", `${path}.source`);
    const connectorInstance = requireString(raw.key, `${path}.key`);
    const tenantId = requireString(raw.tenant_id, `${path}.tenant_id`);
    const auth = (raw.auth ?? {}) as Record<string, unknown>;
    const defaults = (raw.defaults ?? {}) as Record<string, unknown>;
    const instanceDefaults = {
      trustTier: optionalTrustTier(defaults.trust_tier, `${path}.defaults.trust_tier`) ?? 2,
      sensitivity: optionalSensitivity(defaults.sensitivity, `${path}.defaults.sensitivity`) ?? "internal",
    };

    return {
      connectorInstance,
      tenantId,
      ...instanceDefaults,
      apiToken: resolveAuthRef(auth.api_token_ref, `${path}.auth.api_token_ref`),
      syncIntervalMs: parseDurationMs(defaults.sync_interval, `${path}.defaults.sync_interval`, DEFAULT_SYNC_INTERVAL_MS),
      sweepIntervalMs: parseDurationMs(defaults.sweep_interval, `${path}.defaults.sweep_interval`, DEFAULT_SWEEP_INTERVAL_MS),
      backfillMaxPagesPerHour: parseBackfillMaxPagesPerHour(defaults.backfill_max_pages_per_hour, `${path}.defaults.backfill_max_pages_per_hour`),
      containers: requireContainers(raw, path).map((c, ci) => {
        const base = resolveContainer(c, ci, NOTION_ENV_VAR, instanceDefaults);
        const containerPath = `${path}.containers[${ci}]`;
        const rootId = requireString(c.root_id, `${containerPath}.root_id`);
        const rootKey = `${tenantId}\0${rootId.replaceAll("-", "").toLowerCase()}`;
        if (roots.has(rootKey)) {
          throw new Error(`${containerPath}.root_id: "${rootId}" is already a root of another container (roots must not overlap)`);
        }
        roots.add(rootKey);
        return { ...base, rootId, rootType: requireRootType(c.root_type, `${containerPath}.root_type`) };
      }),
    };
  });
}

/** Every sweep re-delivers every Notion page (spec-notion-connector.md "Limits"), so without enforce
 *  mode each sweep pays for enrichment again. Takes plain values: the setting is indexing/'s. */
export function requireSkipUnchangedForNotion(notionEnabled: boolean, skipUnchanged: string | undefined): void {
  if (notionEnabled && skipUnchanged !== "enforce") {
    throw new Error('CONNECTORS_NOTION_ENABLED requires INDEXING_SKIP_UNCHANGED="true" (enforce mode)');
  }
}

function loadEnabled(envVarName: string): boolean {
  return process.env[envVarName] === "true";
}

export function loadConnectorsConfig(): ConnectorsConfig {
  const schedulerTickRaw = process.env.CONNECTORS_RUNTIME_SCHEDULER_TICK_INTERVAL_MS;

  return {
    confluence: { enabled: loadEnabled("CONNECTORS_CONFLUENCE_ENABLED"), instances: parseConfluenceInstances() },
    slack: { enabled: loadEnabled("CONNECTORS_SLACK_ENABLED"), instances: parseSlackInstances() },
    github: { enabled: loadEnabled("CONNECTORS_GITHUB_ENABLED"), instances: parseGitHubInstances() },
    code: { enabled: loadEnabled("CONNECTORS_CODE_ENABLED"), instances: parseCodeInstances() },
    notion: { enabled: loadEnabled("CONNECTORS_NOTION_ENABLED"), instances: parseNotionInstances() },
    runtime: {
      schedulerTickIntervalMs:
        schedulerTickRaw === undefined ? DEFAULT_SCHEDULER_TICK_INTERVAL_MS : Number(schedulerTickRaw),
    },
  };
}

// -- Mapping to each connector plugin's constructor shape --------------------
// (the composition root's one registration line per connector,
// docs/plans/plan-phase-3.md "Cross-module wiring")

export function toConfluenceInstanceConfigs(instances: readonly ValidatedConfluenceInstance[]): ConfluenceInstanceConfig[] {
  return instances.map((i) => ({
    connectorInstance: i.connectorInstance,
    tenantId: i.tenantId,
    baseUrl: i.baseUrl,
    apiToken: i.apiToken,
    email: i.email,
    containers: i.containers.map((c) => ({ containerKey: c.containerKey, mode: c.mode, rootPageId: c.rootPageId })),
  }));
}

export function toGitHubInstanceConfigs(instances: readonly ValidatedGitHubInstance[]): GitHubInstanceConfig[] {
  return instances.map((i) => ({
    connectorInstance: i.connectorInstance,
    tenantId: i.tenantId,
    baseUrl: i.baseUrl,
    apiToken: i.apiToken,
    containerKeys: i.containers.map((c) => c.containerKey),
  }));
}

export function toSlackInstanceConfigs(instances: readonly ValidatedSlackInstance[]): SlackInstanceConfig[] {
  return instances.map((i) => ({
    connectorInstance: i.connectorInstance,
    tenantId: i.tenantId,
    botToken: i.botToken,
    digestGranularity: i.digestGranularity,
    channels: i.containers.map(
      (c): SlackChannelConfig => ({ containerKey: c.containerKey, digestGranularity: c.digestGranularity }),
    ),
  }));
}

export function toCodeInstanceConfigs(instances: readonly ValidatedCodeInstance[]): CodeInstanceConfig[] {
  return instances.map((i) => ({
    connectorInstance: i.connectorInstance,
    tenantId: i.tenantId,
    containers: i.containers.map(
      (c): CodeContainerConfig => ({
        key: c.containerKey,
        repo: c.repo,
        repoPath: c.repoPath,
        branch: c.branch,
        include: c.include,
        exclude: c.exclude,
        defaultExcludes: c.defaultExcludes,
      }),
    ),
  }));
}

export function toNotionInstanceConfigs(instances: readonly ValidatedNotionInstance[]): NotionInstanceConfig[] {
  return instances.map((i) => ({
    connectorInstance: i.connectorInstance,
    tenantId: i.tenantId,
    apiToken: i.apiToken,
    containers: i.containers.map((c) => ({ containerKey: c.containerKey, rootId: c.rootId, rootType: c.rootType })),
  }));
}

// -- Mapping to connectors/runtime/'s scheduling shape -----------------------

/** The common shape every source's validated instance satisfies, enough for
 *  `toRuntimeInstanceConfigs` below to stay source-agnostic. */
interface RuntimeMappableInstance extends ValidatedInstanceDefaults {
  readonly connectorInstance: string;
  readonly tenantId: string;
  readonly syncIntervalMs: number;
  readonly sweepIntervalMs: number;
  readonly backfillMaxPagesPerHour: number;
  readonly containers: readonly ValidatedContainerBase[];
}

/**
 * Builds connectors/runtime/'s `ConnectorInstanceConfig[]` — the shape
 * `RunDueSyncs`/`TriggerFullSync`/`SyncContainer` are constructed with
 * (docs/plans/plan-phase-3.md "Kernel responsibilities" #1/#4). Only
 * ENABLED sources contribute: a disabled source's containers must never be
 * picked up by the automatic scheduler (see this file's "Why `enabled` is
 * kept" note), even though its `Connector` is still constructed above so
 * `TriggerFullSync` can still reach it deliberately.
 *
 * `defaultContextDefaults.scopes` is set to `[]` deliberately: this
 * repo/spec's config never carries an INSTANCE-level scopes default (only
 * per-container, always required — see `requireScopes`), so
 * `resolveContextDefaults`'s `containerOverride.scopes ?? instanceDefaults.scopes`
 * never actually falls back to it in practice. The field still must hold a
 * valid (if unused) `string[]` to satisfy `ContextDefaults`'s type.
 */
export function toRuntimeInstanceConfigs(config: ConnectorsConfig): ConnectorInstanceConfig[] {
  const result: ConnectorInstanceConfig[] = [];

  const sources: Array<{ name: ConnectorSourceName; source: ConnectorSourceConfig<RuntimeMappableInstance> }> = [
    { name: "confluence", source: config.confluence },
    { name: "slack", source: config.slack },
    { name: "github", source: config.github },
    { name: "code", source: config.code },
    { name: "notion", source: config.notion },
  ];

  for (const { name, source } of sources) {
    if (!source.enabled) continue;

    for (const instance of source.instances) {
      result.push({
        connectorInstance: instance.connectorInstance,
        tenantId: instance.tenantId,
        source: name,
        defaultContextDefaults: {
          scopes: [], // never selected — see doc comment above
          trustTier: instance.trustTier,
          sensitivity: instance.sensitivity,
        },
        containers: instance.containers.map(
          (container): ContainerScheduleConfig => ({
            containerKey: container.containerKey,
            syncIntervalMs: instance.syncIntervalMs,
            sweepIntervalMs: instance.sweepIntervalMs,
            backfillMaxPagesPerHour: instance.backfillMaxPagesPerHour,
            contextDefaultsOverride: {
              scopes: [...container.scopes],
              trustTier: container.trustTier,
              sensitivity: container.sensitivity,
            },
          }),
        ),
      });
    }
  }

  return result;
}

/**
 * Every container the operator declared in env, across ALL five sources and whether or not the source is `enabled`: a
 * disabled source's containers still resolve in its connector, so a project container with the same
 * `(tenant, source, containerKey)` must lose (env wins, D8) and may never be created (write-time reservation).
 */
export function toEnvContainerClaims(config: ConnectorsConfig): Array<{ tenantId: string; source: ConnectorSourceName; containerKey: string }> {
  const sources: Array<[ConnectorSourceName, ConnectorSourceConfig<RuntimeMappableInstance>]> = [
    ["confluence", config.confluence],
    ["slack", config.slack],
    ["github", config.github],
    ["code", config.code],
    ["notion", config.notion],
  ];
  return sources.flatMap(([source, cfg]) =>
    cfg.instances.flatMap((i) => i.containers.map((c) => ({ tenantId: i.tenantId, source, containerKey: c.containerKey }))),
  );
}

// Composition of the agent-notes listener (plan-agent-notes.md Phase 3). Everything here is gated by
// AGENT_NOTES_ENABLED: flag off constructs nothing and starts nothing (R17). The runtime-side registration (sourced
// source, parked purge, context-defaults branch) is wired unconditionally in main.ts, so queued notes still drain.
import type { Server } from "node:http";

import {
  AgentKeyAuthenticator,
  createNotesServer,
  DEFAULT_NOTE_CAPS,
  DEFAULT_NOTES_LIMITS,
  ExpireStaleNotes,
  ExpiryScheduler,
  FailureLimiter,
  ForgetAllNotes,
  ForgetNote,
  GetNote,
  GroupReconcileScheduler,
  IndexingNoteCatalog,
  type TenantNoteSettings,
  ListNotes,
  ReconcileGroupNotes,
  RememberNote,
  RuntimeNoteInboxStatus,
  RuntimeNotePusher,
  ShareNote,
  TokenBucketRateLimiter,
  type GroupDirectory,
  type GroupMembership,
  type GroupReconcileMetrics,
  type ScheduleExpiryTick,
  type ScheduleReconcileTick,
  type NotesLimits,
  type NotesLogger,
  type NotesMetrics,
} from "@knowhow/agent-notes";
import type { IngestSourcedPushEvent, PushInboxStatus } from "@knowhow/connectors-runtime";
import type { AgentKeyResolver } from "@knowhow/identity";
import type { DocumentCatalog } from "@knowhow/indexing";

import type { AgentNotesConfig } from "../config/agent-notes.config.js";

export interface AgentNotesComposeDeps {
  config: AgentNotesConfig;
  ingest: Pick<IngestSourcedPushEvent, "execute" | "dropUpsertsForPrefix">;
  inboxStatus: Pick<PushInboxStatus, "pendingCount" | "statusOf">;
  documentCatalog: DocumentCatalog;
  /** Live per-call group lookup for member-facing note reads (plan-memory-groups.md D1/D3). */
  groupMembership: GroupMembership;
  agentKeyResolver: Pick<AgentKeyResolver, "resolve">;
  metrics: NotesMetrics;
  onMemberIdMissing?: () => void;
  logger?: NotesLogger;
  now?: () => number;
  /** Per-tenant note settings (default ttl); built only when the memory flag is on, so none is constructed otherwise. */
  tenantSettings?: TenantNoteSettings;
  /** Built once at the composition root and shared with the MCP memory adapter, so both write identical documents and share one count cache. */
  useCases?: AgentNotesUseCases;
  /** Shared with the MCP memory adapter so both transports draw on the same tenant bucket (R19). Default: fresh ones. */
  limiters?: AgentNotesLimiters;
}

export interface AgentNotesLimiters {
  credential: TokenBucketRateLimiter;
  tenant: TokenBucketRateLimiter;
  failure: FailureLimiter;
}

export function composeAgentNotesLimiters(config: AgentNotesConfig, now: () => number = () => Date.now()): AgentNotesLimiters {
  return {
    credential: new TokenBucketRateLimiter(config.credentialBucket, now),
    tenant: new TokenBucketRateLimiter(config.tenantBucket, now),
    failure: new FailureLimiter(config.failureBucket, now),
  };
}

export interface AgentNotesUseCases {
  remember: RememberNote;
  forget: ForgetNote;
  forgetAll: ForgetAllNotes;
  getNote: GetNote;
  listNotes: ListNotes;
  share: ShareNote;
}

/** Structured, body-free logs (spec: logs carry tenantId, author, key, operation; never the body). */
export const consoleNotesLogger: NotesLogger = {
  warn: (event, fields) => {
    // eslint-disable-next-line no-console
    console.warn(`agent-notes: ${event}`, fields);
  },
  info: (event, fields) => {
    // eslint-disable-next-line no-console
    console.info(`agent-notes: ${event}`, fields);
  },
  debug: (event, fields) => {
    // eslint-disable-next-line no-console
    console.debug(`agent-notes: ${event}`, fields);
  },
};

export function notesLimitsFrom(config: AgentNotesConfig): NotesLimits {
  return {
    ...DEFAULT_NOTES_LIMITS,
    tenantCap: config.tenantCap,
    authorCap: config.authorCap,
    inboxMax: config.inboxMax,
    ...(config.defaultTtlDays !== undefined && { defaultTtlDays: config.defaultTtlDays }),
    caps: { ...DEFAULT_NOTE_CAPS, bodyMaxChars: config.bodyMaxChars },
  };
}

/** One instance of each use case, same limits and metrics for every transport (R19 parity). Constructing is cheap and touches no dependency. */
export function composeAgentNotesUseCases(deps: Omit<AgentNotesComposeDeps, "useCases" | "agentKeyResolver" | "onMemberIdMissing">): AgentNotesUseCases {
  const { config, metrics } = deps;
  const limits = notesLimitsFrom(config);
  const logger = deps.logger ?? consoleNotesLogger;
  const now = deps.now ?? (() => Date.now());
  const pusher = new RuntimeNotePusher(deps.ingest, () => new Date(now()));
  const catalog = new IndexingNoteCatalog(deps.documentCatalog, deps.groupMembership, undefined, logger);
  const inbox = new RuntimeNoteInboxStatus(deps.inboxStatus);
  return {
    remember: new RememberNote({ pusher, catalog, inbox, limits, logger, now, metrics, groups: deps.groupMembership, ...(deps.tenantSettings && { tenantSettings: deps.tenantSettings }) }),
    forget: new ForgetNote({ pusher, catalog, limits, logger }),
    forgetAll: new ForgetAllNotes({ pusher, pending: pusher, catalog, inbox, limits, metrics, logger }),
    getNote: new GetNote({ catalog, inbox, limits }),
    listNotes: new ListNotes({ catalog, limits, groups: deps.groupMembership }),
    share: new ShareNote({ pusher, catalog, inbox, limits, metrics, now, logger, groups: deps.groupMembership }),
  };
}

/** Returns the not-yet-listening server, or `undefined` (and builds nothing) when the flag is off. */
export function composeAgentNotesServer(deps: AgentNotesComposeDeps): { server: Server; close: () => Promise<void> } | undefined {
  const { config } = deps;
  if (!config.enabled) return undefined;

  const logger = deps.logger ?? consoleNotesLogger;
  const now = deps.now ?? (() => Date.now());
  const useCases = deps.useCases ?? composeAgentNotesUseCases(deps);
  const limiters = deps.limiters ?? composeAgentNotesLimiters(config, now);

  return createNotesServer(
    {
      authenticator: new AgentKeyAuthenticator(deps.agentKeyResolver, deps.onMemberIdMissing),
      remember: useCases.remember,
      forget: useCases.forget,
      forgetAll: useCases.forgetAll,
      getNote: useCases.getNote,
      listNotes: useCases.listNotes,
      credentialLimiter: limiters.credential,
      tenantLimiter: limiters.tenant,
      failureLimiter: limiters.failure,
      metrics: deps.metrics,
      logger,
    },
    {
      trustedProxyCount: config.trustedProxyCount,
      headersTimeoutMs: config.headersTimeoutMs,
      requestTimeoutMs: config.requestTimeoutMs,
    },
  );
}

/** Builds and starts the listener with the log-and-skip shape the other transports use: a broken new surface must not take the process down. */
export function startAgentNotesListener(deps: AgentNotesComposeDeps): Server | undefined {
  try {
    const composed = composeAgentNotesServer(deps);
    if (!composed) return undefined;
    composed.server.on("error", (error) => {
      // eslint-disable-next-line no-console
      console.error("agent-notes: transport failed after starting - surface disabled", error);
    });
    composed.server.listen(deps.config.port);
    return composed.server;
  } catch (cause) {
    // eslint-disable-next-line no-console
    console.error("agent-notes: failed to start transport - surface disabled", cause);
    return undefined;
  }
}

export interface AgentNotesExpiryDeps extends Omit<AgentNotesComposeDeps, "agentKeyResolver" | "onMemberIdMissing" | "useCases" | "limiters"> {
  /** Adapted from tenancy's lister at the composition root (rule 14: agent-notes never imports tenancy/). */
  listActiveTenantIds: () => Promise<readonly string[]>;
  scheduleTick?: ScheduleExpiryTick;
}

const errorKind = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

/** The expiry scheduler, or `undefined` (nothing constructed, no timer, no dependency touched) unless the listener flag AND AGENT_NOTES_EXPIRY_ENABLED are on. */
export function composeAgentNotesExpiryScheduler(deps: AgentNotesExpiryDeps) {
  const { config, metrics } = deps;
  if (!config.enabled || !config.expiryEnabled) return undefined;
  const logger = deps.logger ?? consoleNotesLogger;
  const now = deps.now ?? (() => Date.now());
  const expire = new ExpireStaleNotes({
    pusher: new RuntimeNotePusher(deps.ingest, () => new Date(now())),
    catalog: new IndexingNoteCatalog(deps.documentCatalog, deps.groupMembership, undefined, logger),
    inbox: new RuntimeNoteInboxStatus(deps.inboxStatus),
    limits: notesLimitsFrom(config),
    metrics,
    logger,
  });
  return new ExpiryScheduler({
    intervalMs: config.expiryIntervalMs,
    batch: config.expiryBatch,
    listActiveTenantIds: deps.listActiveTenantIds,
    expire,
    now: () => new Date(now()),
    ...(deps.scheduleTick && { scheduleTick: deps.scheduleTick }),
    metrics,
    logger,
    // Class name only: String(error) can carry a connection string or SQL fragment.
    onTenantError: (tenantId, error) => logger.warn("agent_notes.expire_tenant_failed", { tenantId, error_kind: errorKind(error) }),
    onListError: (error) => logger.warn("agent_notes.expire_list_failed", { error_kind: errorKind(error) }),
  });
}

export interface AgentNotesGroupReconcileDeps extends Omit<AgentNotesComposeDeps, "agentKeyResolver" | "onMemberIdMissing" | "useCases" | "limiters" | "metrics"> {
  /** Which groups still exist (accounts' `ExistingGroupIds` through the composition-root bridge). */
  groupDirectory: GroupDirectory;
  listActiveTenantIds: () => Promise<readonly string[]>;
  metrics: GroupReconcileMetrics;
  scheduleTick?: ScheduleReconcileTick;
}

/**
 * The orphaned-group-note hygiene scheduler (plan-memory-groups.md G3), or `undefined` (nothing constructed, no timer, no dependency touched)
 * unless the listener flag is on. It is hygiene, not revocation: access ends when the membership rows go.
 */
export function composeGroupReconcileScheduler(deps: AgentNotesGroupReconcileDeps) {
  const { config } = deps;
  if (!config.enabled) return undefined;
  const logger = deps.logger ?? consoleNotesLogger;
  const now = deps.now ?? (() => Date.now());
  const reconcile = new ReconcileGroupNotes({
    pusher: new RuntimeNotePusher(deps.ingest, () => new Date(now())),
    catalog: new IndexingNoteCatalog(deps.documentCatalog, deps.groupMembership, undefined, logger),
    inbox: new RuntimeNoteInboxStatus(deps.inboxStatus),
    groups: deps.groupDirectory,
    limits: notesLimitsFrom(config),
    metrics: deps.metrics,
    logger,
  });
  return new GroupReconcileScheduler({
    intervalMs: config.groupReconcileIntervalMs,
    batch: config.groupReconcileBatch,
    listActiveTenantIds: deps.listActiveTenantIds,
    reconcile,
    metrics: deps.metrics,
    logger,
    ...(deps.scheduleTick && { scheduleTick: deps.scheduleTick }),
    // Class name only: String(error) can carry a connection string or SQL fragment.
    onTenantError: (tenantId, error) => logger.warn("agent_notes.group_reconcile_tenant_failed", { tenantId, error_kind: errorKind(error) }),
    onListError: (error) => logger.warn("agent_notes.group_reconcile_list_failed", { error_kind: errorKind(error) }),
  });
}

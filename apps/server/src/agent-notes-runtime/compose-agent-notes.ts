// Composition of the agent-notes listener (plan-agent-notes.md Phase 3). Everything here is gated by
// AGENT_NOTES_ENABLED: flag off constructs nothing and starts nothing (R17). The runtime-side registration (sourced
// source, parked purge, context-defaults branch) is wired unconditionally in main.ts, so queued notes still drain.
import type { Server } from "node:http";

import {
  AgentKeyAuthenticator,
  createNotesServer,
  DEFAULT_NOTE_CAPS,
  DEFAULT_NOTES_LIMITS,
  FailureLimiter,
  ForgetNote,
  GetNote,
  IndexingNoteCatalog,
  ListNotes,
  RememberNote,
  RuntimeNoteInboxStatus,
  RuntimeNotePusher,
  TokenBucketRateLimiter,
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
  ingest: Pick<IngestSourcedPushEvent, "execute">;
  inboxStatus: Pick<PushInboxStatus, "pendingCount" | "statusOf">;
  documentCatalog: DocumentCatalog;
  agentKeyResolver: Pick<AgentKeyResolver, "resolve">;
  metrics: NotesMetrics;
  logger?: NotesLogger;
  now?: () => number;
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
};

export function notesLimitsFrom(config: AgentNotesConfig): NotesLimits {
  return {
    ...DEFAULT_NOTES_LIMITS,
    tenantCap: config.tenantCap,
    authorCap: config.authorCap,
    inboxMax: config.inboxMax,
    caps: { ...DEFAULT_NOTE_CAPS, bodyMaxChars: config.bodyMaxChars },
  };
}

/** Returns the not-yet-listening server, or `undefined` (and builds nothing) when the flag is off. */
export function composeAgentNotesServer(deps: AgentNotesComposeDeps): { server: Server; close: () => Promise<void> } | undefined {
  const { config } = deps;
  if (!config.enabled) return undefined;

  const limits = notesLimitsFrom(config);
  const logger = deps.logger ?? consoleNotesLogger;
  const now = deps.now ?? (() => Date.now());
  const pusher = new RuntimeNotePusher(deps.ingest, () => new Date(now()));
  const catalog = new IndexingNoteCatalog(deps.documentCatalog);
  const inbox = new RuntimeNoteInboxStatus(deps.inboxStatus);

  return createNotesServer(
    {
      authenticator: new AgentKeyAuthenticator(deps.agentKeyResolver),
      remember: new RememberNote({ pusher, catalog, inbox, limits, logger, now }),
      forget: new ForgetNote({ pusher, limits, logger }),
      getNote: new GetNote({ catalog, inbox, limits }),
      listNotes: new ListNotes({ catalog, limits }),
      credentialLimiter: new TokenBucketRateLimiter(config.credentialBucket, now),
      tenantLimiter: new TokenBucketRateLimiter(config.tenantBucket, now),
      failureLimiter: new FailureLimiter(config.failureBucket, now),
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

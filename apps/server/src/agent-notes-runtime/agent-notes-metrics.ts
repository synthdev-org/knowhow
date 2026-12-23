/* eslint-disable @typescript-eslint/no-confusing-void-expression, no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// OpenTelemetry instruments behind agent-notes' `NotesMetrics` (spec-agent-notes.md "Observability", R21).
// The module never imports OTel (rule 13); every instrument is created here. Label sets are closed enums, plus
// `tenant_id` on the sampled gauges (one series per active tenant). There is no metric alerting in this repo:
// the gauges, the warn logs and the operator check in docs/ops/hosting.md are the observability.
import type { Counter as OtelCounter, Meter } from "@opentelemetry/api";

import type { NotesMetrics } from "@knowhow/agent-notes";

/** At most this many tenants are sampled per gauge callback; bounds the per-scrape cost. */
export const MAX_SAMPLED_TENANTS = 200;

export interface InboxSample {
  tenantId: string;
  pending: number;
  oldestAgeSeconds: number;
}

export interface AgentNotesTelemetry {
  metrics: NotesMetrics;
  /** `push_inbox_parked_purged_total{source}`, fed by PurgeParkedPushEvents. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  parkedPurged(source: string, count: number): void;
  /** `push_inbox_parked_purge_failures_total{source}`, fed by PurgeParkedPushEvents. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  parkedPurgeFailed(source: string): void;
  /** `agent_notes_gauge_sample_failures_total{gauge}`: a failed gauge sample otherwise looks like an empty backlog. */
  gaugeSampleFailed(gauge: "inbox" | "note_count"): void;
  /** Debug counter: a drain tick claimed its whole per-container cap (R22). */
  tickCapped(): void;
  /** Tenants that used the edge recently in this process (bounded); the `note_count` gauge samples these. */
  recentTenants(): string[];
}

export function createAgentNotesTelemetry(meter: Meter): AgentNotesTelemetry {
  const counter = (name: string, description: string): OtelCounter => meter.createCounter(name, { description });
  const accepted = counter("agent_notes_accepted_total", "Notes accepted (202).");
  const forgotten = counter("agent_notes_forgotten_total", "Forget requests accepted.");
  const rejected = counter("agent_notes_rejected_total", "Requests rejected, by bounded reason.");
  const rateLimited = counter("agent_notes_rate_limited_total", "Requests refused by a rate limiter, by scope (credential, tenant, ip).");
  const limitReached = counter("agent_notes_limit_reached_total", "New notes refused at a volume cap, by scope (tenant, author).");
  const inboxBacklog = counter("agent_notes_inbox_backlog_total", "Writes refused because the tenant's push inbox backlog was full.");
  const secretRejected = counter("agent_notes_secret_rejected_total", "Writes refused by the secret tripwire.");
  const pushError = counter("agent_notes_push_error_total", "Writes or forgets that failed against the runtime or catalog (503).");
  const disputes = counter("agent_notes_disputes_total", "Notes written with a dispute reference.");
  const anchored = counter("agent_notes_anchored_total", "Notes written with code anchors (paths).");
  const purged = counter("push_inbox_parked_purged_total", "Parked push-inbox rows deleted past retention, by source.");
  const purgeFailed = counter("push_inbox_parked_purge_failures_total", "Parked push-inbox purge sweeps that threw, by source. A stalled purge voids the retention guarantee.");
  const sampleFailed = counter("agent_notes_gauge_sample_failures_total", "Agent-notes gauge samples that failed, by gauge (inbox, note_count).");
  const capped = counter("agent_notes_drain_tick_capped_total", "Drain ticks where the agent-notes container hit its per-tick row cap (debug).");

  const recent = new Set<string>();
  return {
    metrics: {
      // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
      accepted: () => accepted.add(1),
      forgotten: () => forgotten.add(1),
      rejected: (reason) => rejected.add(1, { reason }),
      rateLimited: (scope) => rateLimited.add(1, { scope }),
      // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
      limitReached: (scope) => limitReached.add(1, { scope }),
      inboxBacklog: () => inboxBacklog.add(1),
      // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
      secretRejected: () => secretRejected.add(1),
      // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
      pushError: () => pushError.add(1),
      disputesWritten: () => disputes.add(1),
      // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
      anchoredWritten: () => anchored.add(1),
      tenantSeen: (tenantId) => {
        recent.delete(tenantId); // keep insertion order = recency
        recent.add(tenantId);
        if (recent.size > MAX_SAMPLED_TENANTS) {
          const oldest = recent.values().next().value;
          if (oldest !== undefined) recent.delete(oldest);
        }
      },
    },
    parkedPurged: (source, count) => purged.add(count, { source }),
    parkedPurgeFailed: (source) => purgeFailed.add(1, { source }),
    gaugeSampleFailed: (gauge) => sampleFailed.add(1, { gauge }),
    tickCapped: () => capped.add(1),
    recentTenants: () => [...recent],
  };
}

/** `agent_key_rejected_total{reason}` for identity's AgentKeyResolver (reason: expired, revoked, unknown). */
export function createAgentKeyRejectedCounter(meter: Meter): OtelCounter {
  const c = meter.createCounter("agent_key_rejected_total", { description: "Agent keys rejected at resolve, by reason (expired, revoked, unknown)." });
  for (const reason of ["expired", "revoked", "unknown"]) c.add(0, { reason }); // seeded so absent differs from zero
  return c;
}

export interface AgentNotesGaugeSources {
  /** Tenants with pending agent-notes rows (cross-tenant read; the existing elevated listPendingContainerRefs path). */
  sampleInbox(): Promise<InboxSample[]>;
  recentTenants(): string[];
  noteCount(tenantId: string): Promise<number>;
  /** Called when a sample throws; the series is skipped for that scrape. */
  onSampleFailed?(gauge: "inbox" | "note_count"): void;
}

/** The three sampled gauges. A failing source skips that sample, never throws into the SDK. */
export function registerAgentNotesGauges(meter: Meter, sources: AgentNotesGaugeSources): void {
  const pending = meter.createObservableGauge("agent_notes_inbox_pending", { description: "Agent-notes rows waiting in the push inbox, per tenant." });
  const oldest = meter.createObservableGauge("agent_notes_oldest_pending_age_seconds", { description: "Age in seconds of the oldest waiting agent-notes row, per tenant.", unit: "s" });
  const count = meter.createObservableGauge("agent_notes_note_count", { description: "Indexed agent notes, per recently active tenant." });

  // One batch callback so both inbox gauges come from a single cross-tenant sample.
  meter.addBatchObservableCallback(
    async (result) => {
      try {
        for (const s of (await sources.sampleInbox()).slice(0, MAX_SAMPLED_TENANTS)) {
          result.observe(pending, s.pending, { tenant_id: s.tenantId });
          result.observe(oldest, s.oldestAgeSeconds, { tenant_id: s.tenantId });
        }
      } catch {
        // a failed sample leaves the series absent for this scrape
        sources.onSampleFailed?.("inbox");
      }
    },
    [pending, oldest],
  );
  count.addCallback(async (result) => {
    for (const tenantId of sources.recentTenants()) {
      try {
        result.observe(await sources.noteCount(tenantId), { tenant_id: tenantId });
      } catch {
        // skip this tenant for this scrape
        sources.onSampleFailed?.("note_count");
      }
    }
  });
}

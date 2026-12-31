// Emits audit events to the plugin's sink, after the fact and fire-and-forget (docs/tenant-guides/audit-export.md).
// Bounded: each call has a time budget and at most `maxInFlight` calls run at once. The slot is released when the plugin call
// actually settles, not when the budget runs out, so a plugin that hangs cannot pile up abandoned calls. A call that never settles
// would hold its slot forever, so after a hard ceiling (10 budgets) the slot is reclaimed and the leak is counted on its own counter.
// Never throws, never retries.
import type { AuditEvent, AuditSinkPort } from "@knowhow/tier1-ports";

import type { AuditEmitter } from "../domain/audit-emitter.js";
import type { MetricCounter } from "../domain/authentication-method.js";

export const AUDIT_EMIT_BUDGET_MS = 3000;
export const AUDIT_MAX_IN_FLIGHT = 32;
export const AUDIT_EMIT_RECLAIM_FACTOR = 10;
export const AUDIT_EMIT_RECLAIM_MS = AUDIT_EMIT_RECLAIM_FACTOR * AUDIT_EMIT_BUDGET_MS;
// Per failing outcome, at most one warn line per window (with a count of the lines held back): the tenant is named in the log
// because a metric label cannot carry it, and a plugin outage must not turn into one log line per request.
export const AUDIT_WARN_WINDOW_MS = 60_000;
/** The closed outcome set of the emit counter, seeded at 0 so "absent" and "zero" differ on a dashboard. */
export const AUDIT_EMIT_OUTCOMES = ["sent", "failed", "timeout", "dropped", "capture_failed"] as const;

export interface PluginAuditEmitterDeps {
  sink: AuditSinkPort;
  budgetMs?: number;
  maxInFlight?: number;
  /** Hard ceiling after which a call that has not settled gives its slot back; defaults to 10 times the budget. */
  reclaimMs?: number;
  /** `outcome` is one of sent | failed | timeout | dropped | capture_failed; every offered event counts exactly one (capture_failed is counted by the capture hook, which never reached this emitter). */
  counter?: MetricCounter;
  /** Counts a call that never settled and had its slot reclaimed. Separate from `counter`, so the outcomes there sum to the events offered. */
  reclaimedCounter?: MetricCounter;
  // eslint-disable-next-line no-unused-vars -- parameter names in a type signature
  warn?: (message: string, fields: Record<string, unknown>) => void;
}

export class PluginAuditEmitter implements AuditEmitter {
  private inFlight = 0;
  private readonly lastWarn = new Map<string, { at: number; held: number }>();
  private readonly budgetMs: number;
  private readonly maxInFlight: number;
  private readonly reclaimMs: number;

  constructor(private readonly deps: PluginAuditEmitterDeps) {
    this.budgetMs = deps.budgetMs ?? AUDIT_EMIT_BUDGET_MS;
    this.maxInFlight = deps.maxInFlight ?? AUDIT_MAX_IN_FLIGHT;
    this.reclaimMs = deps.reclaimMs ?? AUDIT_EMIT_RECLAIM_FACTOR * this.budgetMs;
    try {
      for (const outcome of AUDIT_EMIT_OUTCOMES) deps.counter?.add(0, { outcome });
      deps.reclaimedCounter?.add(0);
    } catch {
      // A broken meter must not stop the host starting.
    }
  }

  /** Slots held by plugin calls that have not settled (an observable gauge reads this). */
  get inFlightSlots(): number {
    return this.inFlight;
  }

  emit(event: AuditEvent): void {
    try {
      this.send(event);
    } catch (error) {
      this.count("failed");
      this.warn("failed", this.tenantOf(event), error);
    }
  }

  private send(event: AuditEvent): void {
    if (this.inFlight >= this.maxInFlight) {
      this.count("dropped");
      this.warn("dropped", this.tenantOf(event));
      return;
    }
    // Read before anything is started: an event that cannot be read must fail here, not leave a slot taken.
    const input = { tenantId: event.tenantId, events: [event] };
    this.inFlight += 1;
    let counted = false;
    // True only for the first outcome of a call: a late settle after a timeout is neither counted nor warned about again.
    const countOnce = (outcome: string): boolean => {
      if (counted) return false;
      counted = true;
      this.count(outcome);
      return true;
    };
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.inFlight -= 1;
    };
    const timer = setTimeout(() => {
      countOnce("timeout");
      this.warn("timeout", input.tenantId);
    }, this.budgetMs);
    timer.unref();
    const reclaim = setTimeout(() => {
      if (released) return;
      release();
      try {
        this.deps.reclaimedCounter?.add(1);
      } catch {
        // A broken meter must not reach the request.
      }
      this.warn("reclaimed", input.tenantId);
    }, this.reclaimMs);
    reclaim.unref();
    // Promise.resolve().then also catches a synchronous throw from the plugin.
    Promise.resolve()
      .then(() => this.deps.sink.record(input))
      .then((result) => {
        if (countOnce(result.ok ? "sent" : "failed") && !result.ok) this.warn("failed", input.tenantId);
      })
      .catch((error: unknown) => {
        if (countOnce("failed")) this.warn("failed", input.tenantId, error);
      })
      .finally(() => {
        clearTimeout(timer);
        clearTimeout(reclaim);
        release();
      });
  }

  private count(outcome: string): void {
    try {
      this.deps.counter?.add(1, { outcome });
    } catch {
      // A broken meter must not reach the request.
    }
  }

  private tenantOf(event: AuditEvent): string {
    try {
      return event.tenantId;
    } catch {
      return "unreadable";
    }
  }

  // The error name only: an error message could carry event content. Tenant id and outcome are not secrets.
  private warn(outcome: string, tenantId: string, error?: unknown): void {
    try {
      const now = Date.now();
      const last = this.lastWarn.get(outcome);
      if (last !== undefined && now - last.at < AUDIT_WARN_WINDOW_MS) {
        last.held += 1;
        return;
      }
      this.lastWarn.set(outcome, { at: now, held: 0 });
      (this.deps.warn ?? ((m, f) => console.warn(m, f)))("accounts: audit emit failed", {
        outcome,
        tenantId,
        suppressed: last?.held ?? 0,
        ...(error === undefined ? {} : { error: error instanceof Error ? error.name : "unknown" }),
      });
    } catch {
      // never reaches the request
    }
  }
}

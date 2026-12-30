// Emits audit events to the plugin's sink, after the fact and fire-and-forget (docs/tenant-guides/audit-export.md).
// Bounded: each call has a time budget and at most `maxInFlight` calls run at once. The slot is released when the plugin call
// actually settles, not when the budget runs out, so a plugin that hangs cannot pile up abandoned calls. Never throws, never retries.
import type { AuditEvent, AuditSinkPort } from "@knowhow/tier1-ports";

import type { AuditEmitter } from "../domain/audit-emitter.js";
import type { MetricCounter } from "../domain/authentication-method.js";

export const AUDIT_EMIT_BUDGET_MS = 3000;
export const AUDIT_MAX_IN_FLIGHT = 32;
// Per failing outcome, at most one warn line per window (with a count of the lines held back): the tenant is named in the log
// because a metric label cannot carry it, and a plugin outage must not turn into one log line per request.
export const AUDIT_WARN_WINDOW_MS = 60_000;

export interface PluginAuditEmitterDeps {
  sink: AuditSinkPort;
  budgetMs?: number;
  maxInFlight?: number;
  /** `outcome` is one of sent | failed | timeout | dropped. */
  counter?: MetricCounter;
  // eslint-disable-next-line no-unused-vars -- parameter names in a type signature
  warn?: (message: string, fields: Record<string, unknown>) => void;
}

export class PluginAuditEmitter implements AuditEmitter {
  private inFlight = 0;
  private readonly lastWarn = new Map<string, { at: number; held: number }>();
  private readonly budgetMs: number;
  private readonly maxInFlight: number;

  constructor(private readonly deps: PluginAuditEmitterDeps) {
    this.budgetMs = deps.budgetMs ?? AUDIT_EMIT_BUDGET_MS;
    this.maxInFlight = deps.maxInFlight ?? AUDIT_MAX_IN_FLIGHT;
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
    const countOnce = (outcome: string): void => {
      if (counted) return;
      counted = true;
      this.count(outcome);
    };
    const timer = setTimeout(() => {
      countOnce("timeout");
      this.warn("timeout", input.tenantId);
    }, this.budgetMs);
    timer.unref();
    // Promise.resolve().then also catches a synchronous throw from the plugin.
    Promise.resolve()
      .then(() => this.deps.sink.record(input))
      .then((result) => {
        countOnce(result.ok ? "sent" : "failed");
        if (!result.ok) this.warn("failed", input.tenantId);
      })
      .catch((error: unknown) => {
        countOnce("failed");
        this.warn("failed", input.tenantId, error);
      })
      .finally(() => {
        clearTimeout(timer);
        this.inFlight -= 1;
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

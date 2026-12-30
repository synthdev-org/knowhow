// Emits audit events to the plugin's sink, after the fact and fire-and-forget (docs/tenant-guides/audit-export.md).
// Bounded: each call has a time budget and at most `maxInFlight` calls run at once. The slot is released when the plugin call
// actually settles, not when the budget runs out, so a plugin that hangs cannot pile up abandoned calls. Never throws, never retries.
import type { AuditEvent, AuditSinkPort } from "@knowhow/tier1-ports";

import type { AuditEmitter } from "../domain/audit-emitter.js";
import type { MetricCounter } from "../domain/authentication-method.js";

export const AUDIT_EMIT_BUDGET_MS = 3000;
export const AUDIT_MAX_IN_FLIGHT = 32;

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
      this.warn(error);
    }
  }

  private send(event: AuditEvent): void {
    if (this.inFlight >= this.maxInFlight) {
      this.count("dropped");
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
    }, this.budgetMs);
    timer.unref();
    // Promise.resolve().then also catches a synchronous throw from the plugin.
    Promise.resolve()
      .then(() => this.deps.sink.record(input))
      .then((result) => {
        countOnce(result.ok ? "sent" : "failed");
      })
      .catch((error: unknown) => {
        countOnce("failed");
        this.warn(error);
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

  // The error name only: an error message could carry event content.
  private warn(error: unknown): void {
    try {
      (this.deps.warn ?? ((m, f) => console.warn(m, f)))("accounts: audit emit failed", { error: error instanceof Error ? error.name : "unknown" });
    } catch {
      // never reaches the request
    }
  }
}

import { AUDIT_MAX_IN_FLIGHT } from "@knowhow/accounts";
import type { Meter } from "@opentelemetry/api";

/** `knowhow.accounts.audit.emit.in_flight`: plugin sink calls holding a slot right now. Pair it with the cap (32, `AUDIT_MAX_IN_FLIGHT`): a gauge pinned at the cap means `dropped` is next. */
export function registerAuditEmitInFlightGauge(meter: Meter, emitter: { readonly inFlightSlots: number }): void {
  meter
    .createObservableGauge("knowhow.accounts.audit.emit.in_flight", { description: `audit sink calls that have not settled and hold a slot (cap: ${AUDIT_MAX_IN_FLIGHT})` })
    .addCallback((result) => {
      result.observe(emitter.inFlightSlots);
    });
}

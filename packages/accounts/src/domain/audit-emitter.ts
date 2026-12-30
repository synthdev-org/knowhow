// Driven port: the host hands each audit event to whatever records it. emit is synchronous and returns nothing: an implementation
// must never throw and never make the caller wait (the audited request has already been answered or is about to be).
import type { AuditEvent } from "@knowhow/tier1-ports";

export interface AuditEmitter {
  // eslint-disable-next-line no-unused-vars -- parameter name in a type signature
  emit(event: AuditEvent): void;
}

/** No plugin, no audit facet: nothing is recorded and nothing is registered on the request path. */
export const NoopAuditEmitter: AuditEmitter = {
  emit: () => undefined,
};

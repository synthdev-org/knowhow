// The injectable clock port (mirrors accounts/src/domain/clock.ts and
// connectors/runtime/src/adapters/scheduler/clock.ts's own convention — every
// module defines its own rather than importing another's, architecture rule
// 5/7). `RefreshLicenseState`, `deriveLicenseStatus`'s callers, and
// `ManagedTenantSource`'s TTL/staleness bookkeeping all take this port
// rather than calling `new Date()` directly, so tests advance time
// deterministically (rule-testing rule 6 — no real sleeps).

export interface Clock {
  now(): Date;
}

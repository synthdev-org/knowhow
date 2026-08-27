// The one state machine (spec-licensing.md Decision 3), shared unmodified by
// both `LicenseSource` implementations (Decision 4) — self-hosted contributes
// the first four `NotValidReason`s, managed contributes the rest, but
// `deriveLicenseStatus` (./derive-license-status.ts) never has to know which
// produced a given `RawEntitlement`.

export type NotValidReason =
  // self-hosted (SelfHostedTokenSource)
  | "not_installed"
  | "invalid_signature"
  | "expired"
  | "revoked"
  // managed (ManagedTenantSource)
  | "subscription_lapsed"
  | "suspended"
  | "trial_expired"
  // derive-license-status.ts's own fail-closed fallback: a persisted
  // `RawEntitlement` with a past/present `notValidSince` but a `null`
  // `notValidReason` — a shape no writer in this module produces, but one a
  // migration bug, partial write, or direct DB edit could. Reported instead
  // of silently treated as "valid".
  | "data_integrity_error";

export type LicenseStatus =
  | { state: "valid" }
  | { state: "warning"; reason: NotValidReason; notValidSince: Date; disablesAt: Date }
  | { state: "disabled"; reason: NotValidReason; notValidSince: Date };

// spec-accounts.md "Domain model" / design principle 2 ("Role is binary and
// coarse on purpose"). Exactly two values in v1 — no custom/per-permission
// roles (Non-goals). CASL is adopted specifically because it doesn't
// foreclose finer-grained roles later (docs/adr/0004), but this type itself
// stays a closed union until a new spec widens it.

export type Role = "admin" | "member";

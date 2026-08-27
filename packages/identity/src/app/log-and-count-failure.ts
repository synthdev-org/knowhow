// Shared "log + increment a Counter" shape for OAuthResolver/
// RegisterOAuthClient's own fail() helpers (code-review finding: both
// classes independently hand-rolled an identical console+counter pairing
// with only the log level, message, field shape, and counter attribute key
// differing per class — those differences are real domain distinctions
// (resolve-time failures are potentially-anonymous/malicious input logged at
// "error"; registration failures are an authenticated admin's mistake
// logged at "warn"), so only the mechanical log+count pairing is shared
// here — each class still owns its own message, fields, and typed return
// value.

import type { Counter } from "./metrics-counter.js";

export function logAndCountFailure(
  level: "error" | "warn",
  message: string,
  fields: Record<string, unknown>,
  counter: Counter,
  counterAttributes: Record<string, string>,
): void {
  console[level](message, fields);
  counter.add(1, counterAttributes);
}

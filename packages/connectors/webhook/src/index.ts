// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module (accounts/'s Phase 3 wrappers,
// apps/server's Phase 4 composition root) reaches connectors/webhook only
// through these names, never by deep-importing a file under domain/ app/
// adapters/ directly. Mirrors packages/identity/src/index.ts's and
// packages/accounts/src/index.ts's barrel style: grouped by layer, type-only
// exports via `export type` where the symbol is erased at runtime.

// --- domain/ — entities, value objects (architecture rule 4: plain data
// only, no HTTP/framework/DB types). ---
export {
  DEFAULT_SIGNING_TOLERANCE_SECONDS,
  type WebhookContainer,
  type WebhookContainerFormat,
  type WebhookContainerStatus,
  type WebhookSensitivity,
  type WebhookTrustTier,
} from "./domain/webhook-container.js";
export { isValidDotPath, validateFieldMapping, type FieldMapping } from "./domain/field-mapping.js";
export { mapPayload, resolveDotPath, type MappingProblem, type PayloadMappingOutcome } from "./domain/payload-mapper.js";
// plan-webhook-completion.md Phase 2 — HMAC signature verification.
export {
  verifyWebhookSignature,
  type SignatureVerificationOutcome,
  type SignatureVerificationReason,
} from "./domain/signature-verifier.js";
export type { SigningSecretCipher } from "./domain/signing-secret-cipher.js";

// --- domain/ — typed errors (architecture rule 12: port/use-case failures
// handled explicitly via instanceof/`.name`, never raw/opaque errors — the
// shape `accounts/adapters/http`'s later management-call error-taxonomy
// mapping needs, per spec-webhook-connector.md's own note). ---
export { ValidationError, WebhookContainerNotFoundError } from "./domain/errors.js";

// --- domain/ — driven port (architecture rule 3: owned by domain,
// implemented by adapters/postgres). ---
export type { WebhookContainerHealthFields, WebhookContainerStore } from "./domain/webhook-container-store.js";
export type { WebhookContainerHealth } from "./domain/webhook-container-health.js";

// -- Connector health domain (docs/specs/spec-connector-health.md
// Decision 1/3 — re-exported from connectors/runtime rather than duplicated;
// this module already depends on connectors-runtime for other symbols
// below, so there is no new cross-module dependency to sharing this one
// too). ---
export { sanitizeLastError } from "@knowhow/connectors-runtime";

// --- domain/ — driving port (architecture rule 3/14: the one narrow door
// accounts/'s Phase 3 management-plane wrappers call through — exactly as
// they already call identity/'s ApiKeyIssuer/Lister/Revoker today). ---
export type {
  CreateWebhookContainerInput,
  DisableWebhookContainerInput,
  UpdateWebhookContainerInput,
  WebhookContainerAdmin,
} from "./domain/webhook-container-admin.js";

// --- app/ — use cases orchestrating domain + ports. `CreateWebhookContainer`/
// `UpdateWebhookContainer`/`DisableWebhookContainer` implement
// `WebhookContainerAdmin`; `ReceiveWebhook` is the request-path use case
// `adapters/http`'s receiver calls. ---
export {
  ReceiveWebhook,
  type ReceiveWebhookDeps,
  type ReceiveWebhookResult,
  type WebhookRequestHeaders,
} from "./app/receive-webhook.js";
export { CreateWebhookContainer, MIN_SIGNING_SECRET_LENGTH, type CreateWebhookContainerDeps } from "./app/create-webhook-container.js";
export { UpdateWebhookContainer, type UpdateWebhookContainerDeps } from "./app/update-webhook-container.js";
export { DisableWebhookContainer, type DisableWebhookContainerDeps } from "./app/disable-webhook-container.js";
// The concrete WebhookContainerAdmin implementation — composes the three use
// cases above into the single port accounts/app's Phase 3 wrappers depend on.
export { WebhookContainerAdminService, type WebhookContainerAdminServiceDeps } from "./app/webhook-container-admin.js";
// The health-surface read (spec "Durable inbox") — a distinct, narrow
// consumer relationship from WebhookContainerAdmin (rule 14: a read, not a
// management action), composing this module's own store with a live read
// from connectors/runtime's PushInboxStore.countParked.
export { GetWebhookContainerHealth, type GetWebhookContainerHealthDeps, type GetWebhookContainerHealthInput } from "./app/get-webhook-container-health.js";
// docs/specs/spec-connector-health.md Decision 1 — the tenant-wide list
// extending GetWebhookContainerHealth above (plan-deliver-connector-
// health.md WP3), the module that owns the table owning the use case.
export {
  ListWebhookContainerHealth,
  type ListWebhookContainerHealthDeps,
  type WebhookContainerHealthSummary,
} from "./app/list-webhook-container-health.js";
// docs/specs/spec-connector-health.md Decision 3 (plan-deliver-connector-
// health.md WP6) — the "Redeliver parked events" admin remediation action,
// reusing connectors/runtime's existing DeliverPushEvents machinery rather
// than a new delivery code path (Assumption A3).
export {
  RedeliverParkedEvents,
  type RedeliverParkedEventsDeps,
  type RedeliverParkedEventsResult,
} from "./app/redeliver-parked-events.js";

// --- adapters/postgres/ — webhook_container persistence, sole owner of that
// table (architecture rule 11). `PgConnection`/`PgPool`/`PgPoolClient` are
// the minimal connection shapes the composition root hands this adapter —
// mirrors identity/'s and accounts/'s own copies of this exact shape (each
// module defines its own rather than importing another's, architecture rule
// 5/7). `withTenantConnection` (adapters/postgres/tenant-scoped.ts) is
// deliberately NOT exported — a module-internal helper, not part of this
// module's public surface. ---
export type { PgConnection, PgPool, PgPoolClient } from "./adapters/postgres/pg-pool.js";
export { PgWebhookContainerStore } from "./adapters/postgres/pg-webhook-container-store.js";

// --- adapters/crypto/ — production SigningSecretCipher (plan-webhook-
// completion.md Phase 2), AES-256-GCM, mirrors accounts/'s own
// OidcClientSecretCipher export shape. ---
export {
  WebhookSigningSecretCipher,
  WEBHOOK_SIGNING_ENCRYPTION_KEY_BYTES,
  type WebhookSigningSecretCipherDeps,
} from "./adapters/crypto/webhook-signing-secret-cipher.js";

// --- adapters/http/ — the receiver: POST /webhooks/incoming/{webhookToken}
// (spec-webhook-connector.md "Request flow"). `createWebhookReceiverServer`
// mirrors @knowhow/accounts's `createAccountsServer(deps, options)` factory
// shape: returns a bare node:http `Server` plus a `close()` — this module
// never starts its own listener (Phase 4's composition root mounts it on its
// own dedicated port, per spec-modules.md's "HTTP surface topology"). ---
export {
  createWebhookReceiverServer,
  MAX_BODY_BYTES,
  PayloadTooLargeError,
  type WebhookReceiverDeps,
  type WebhookReceiverMetrics,
  type WebhookReceiverServerOptions,
  type WebhookRequestLogger,
  type WebhookResponseCode,
} from "./adapters/http/webhook-receiver.js";
export {
  DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY,
  DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND,
  TokenBucketRateLimiter,
  type TokenBucketConfig,
} from "./adapters/http/rate-limiter.js";

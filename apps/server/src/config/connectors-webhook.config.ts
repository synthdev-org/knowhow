// Config namespace: CONNECTORS_WEBHOOK_* only (architecture rule 13 — this
// loader reads only its own leaf's env vars, mirroring accounts.config.ts's
// own convention). This is `connectors/webhook`'s own namespace, distinct
// from connectors/runtime's existing CONNECTORS_RUNTIME_* one
// (connectors.config.ts) — `DeliverPushEvents`' drain cadence is deliberately
// NOT duplicated here: `loadConnectorsConfig().runtime.schedulerTickIntervalMs`
// already owns it (plan-deliver-webhook-connector.md Phase 4: "its config
// lives with its owner" — connectors/runtime, not connectors/webhook).
//
// `CONNECTORS_WEBHOOK_ENABLED` is the spec's kill switch
// (spec-webhook-connector.md "Rollout & operability": "default: enabled,
// disabled only by the literal string \"false\"") — the same
// `enabledUnlessLiterallyFalse` convention `ACCOUNTS_HTTP_TRANSPORT_ENABLED`/
// `CONNECTORS_{CONFLUENCE,SLACK,GITHUB,CODE}_ENABLED` already use (see
// accounts.config.ts's own header comment for why this deviates from the
// repo's more common `=== "true"` idiom: a typo'd env value must never
// silently disable a surface that defaults open). Read once at boot;
// toggling requires a process restart, same as those.
//
// Rate-limit defaults are NOT restated here as fresh magic numbers — they
// import `@knowhow/connectors-webhook`'s own exported
// `DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY`/`DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND`
// (120 burst / 1 per second == 60/min sustained, spec "Rate limiting /
// abuse"), so there is exactly one place either number is decided.

import { DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY, DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND } from "@knowhow/connectors-webhook";

import { enabledUnlessLiterallyFalse } from "./parse-boolean.js";
import { parseOptionalNumber } from "./parse-number.js";
import { parseOptionalPort } from "./parse-port.js";

/** spec-webhook-connector.md "Rate limiting / abuse": "Body size cap: default
 *  1 MiB (413)". */
const DEFAULT_BODY_SIZE_CAP_BYTES = 1_048_576;

export interface ConnectorsWebhookRateLimitConfig {
  readonly capacity: number;
  readonly refillPerSecond: number;
}

/** plan-webhook-completion.md Phase 2 — the AES-256-GCM key backing
 *  `WebhookSigningSecretCipher` must decode (standard, NOT URL-safe, base64)
 *  to exactly this many bytes — mirrors accounts.config.ts's own
 *  `OIDC_ENCRYPTION_KEY_BYTES` constant/validation pattern exactly. Generate
 *  one with `openssl rand -base64 32`. */
const SIGNING_ENCRYPTION_KEY_BYTES = 32;

/** Unlike `ACCOUNTS_OIDC_ENCRYPTION_KEY` (only required when
 *  `ACCOUNTS_SSO_ENABLED` isn't `"false"`), this key has no equivalent
 *  per-feature kill switch to gate behind — HMAC signing is a per-container
 *  opt-in (whether a container has a secret configured), not a deployment-
 *  wide toggle, and `WebhookContainerAdminService`/`ReceiveWebhook` are
 *  always constructed regardless of `CONNECTORS_WEBHOOK_ENABLED`. So this is
 *  unconditionally required at load time, same fail-fast-at-startup
 *  discipline, just without accounts.config.ts's conditional gate. */
function loadSigningEncryptionKey(): Buffer {
  const raw = process.env.CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY;
  if (raw === undefined || raw.trim() === "") {
    throw new Error(
      "CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY is required — generate one with `openssl rand -base64 32`",
    );
  }

  const decoded = Buffer.from(raw, "base64");
  if (decoded.length !== SIGNING_ENCRYPTION_KEY_BYTES) {
    throw new Error(
      `CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY must decode (standard base64) to exactly ${SIGNING_ENCRYPTION_KEY_BYTES} bytes, got ${decoded.length} — generate one with \`openssl rand -base64 32\``,
    );
  }
  return decoded;
}

export interface ConnectorsWebhookConfig {
  /** connectors/webhook/adapters/http's own dedicated HTTP server port
   *  (mirrors ACCOUNTS_HTTP_PORT/WIKI_HTTP_PORT/MCP_SERVER_PORT/
   *  MARKETING_HTTP_PORT/ADMIN_HTTP_PORT — main.ts's own
   *  `DEFAULT_CONNECTORS_WEBHOOK_HTTP_PORT` fallback applies when unset). */
  readonly port?: number;
  /** CONNECTORS_WEBHOOK_ENABLED — the receiver's own incident-response kill
   *  switch (spec "Rollout & operability"). When `false`, main.ts registers
   *  NO route at all (a plain 404 from the absence of any route, never a
   *  401/503 from inside the module — no existence oracle). Deliberately
   *  does NOT gate `DeliverPushEvents`' drain loop — the spec is explicit
   *  that the drain loop "is unaffected by this flag" so already-accepted
   *  events keep draining even while intake is paused. */
  readonly enabled: boolean;
  /** CONNECTORS_WEBHOOK_RATE_LIMIT_CAPACITY / _REFILL_PER_SEC — the
   *  receiver's per-token token-bucket config (spec "Rate limiting / abuse":
   *  "60 sustained requests/min, burst 120, per token"). */
  readonly rateLimit: ConnectorsWebhookRateLimitConfig;
  /** CONNECTORS_WEBHOOK_BODY_SIZE_CAP_BYTES — the receiver's per-request body
   *  size cap (spec "Rate limiting / abuse": "Body size cap: default 1 MiB
   *  (413)"). Passed through at the composition root to
   *  `createWebhookReceiverServer`'s `maxBodyBytes` option
   *  (`adapters/http/webhook-receiver.ts`), which defaults to its exported
   *  `MAX_BODY_BYTES` constant when no override is supplied. */
  readonly bodySizeCapBytes: number;
  /** CONNECTORS_WEBHOOK_BATCH_MAX_ITEMS / _BATCH_ENABLED (plan-webhook-
   *  completion.md Phase 1) — batch payloads' own boot-time/restart-required
   *  config, same `enabledUnlessLiterallyFalse` convention as `enabled`
   *  above. Batch is on-by-default (an intended fix, decision log #9 — not a
   *  regression for existing containers). */
  readonly batch: ConnectorsWebhookBatchConfig;
  /** CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY, decoded from standard
   *  base64 — the AES-256-GCM key backing `WebhookSigningSecretCipher`
   *  (plan-webhook-completion.md Phase 2). Always present — see
   *  `loadSigningEncryptionKey`'s own doc comment for why this key has no
   *  conditional gate the way `ACCOUNTS_OIDC_ENCRYPTION_KEY` does. */
  readonly signingEncryptionKey: Buffer;
  /** CONNECTORS_WEBHOOK_MANIFEST_RECONCILIATION_ENABLED (plan-webhook-
   *  completion.md Phase 3) — gates whether Phase 4's composition root
   *  registers `DeliverManifestReconciliations`' scheduler tick at all,
   *  independent of `enabled` above and of any per-container
   *  `fullSyncEnabled` flag. Same `enabledUnlessLiterallyFalse` convention,
   *  default enabled, boot-time/restart-required. The config KEY is added
   *  here in Phase 3 (this is what it gates), but nothing in this phase
   *  reads it yet — Phase 3 does not construct `DeliverManifestReconciliations`
   *  or wire the scheduler; Phase 4 is the first reader. Rows already
   *  `pending` stay durably queued and resume once re-enabled — this switch
   *  never drops data, only pauses the drain loop. */
  readonly manifestReconciliation: ConnectorsWebhookManifestReconciliationConfig;
  /** CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS (plan-webhook-completion.md Phase
   *  4) — the manifest's own item-count cap, deliberately SEPARATE from
   *  `batch.maxItems` (Assumptions: "since a manifest must declare an entire
   *  live set in one request", default 5,000 vs. batch's 100).
   *  Deployment-level, read once at boot. */
  readonly manifest: ConnectorsWebhookManifestConfig;
}

export interface ConnectorsWebhookBatchConfig {
  readonly enabled: boolean;
  readonly maxItems: number;
}

export interface ConnectorsWebhookManifestReconciliationConfig {
  readonly enabled: boolean;
}

export interface ConnectorsWebhookManifestConfig {
  readonly maxItems: number;
}

const DEFAULT_BATCH_MAX_ITEMS = 100;
const DEFAULT_MANIFEST_MAX_ITEMS = 5_000;

export function loadConnectorsWebhookConfig(): ConnectorsWebhookConfig {
  return {
    port: parseOptionalPort("CONNECTORS_WEBHOOK_HTTP_PORT", process.env.CONNECTORS_WEBHOOK_HTTP_PORT),
    enabled: enabledUnlessLiterallyFalse(process.env.CONNECTORS_WEBHOOK_ENABLED),
    rateLimit: {
      capacity:
        parseOptionalNumber("CONNECTORS_WEBHOOK_RATE_LIMIT_CAPACITY", process.env.CONNECTORS_WEBHOOK_RATE_LIMIT_CAPACITY) ??
        DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY,
      refillPerSecond:
        parseOptionalNumber(
          "CONNECTORS_WEBHOOK_RATE_LIMIT_REFILL_PER_SEC",
          process.env.CONNECTORS_WEBHOOK_RATE_LIMIT_REFILL_PER_SEC,
        ) ?? DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND,
    },
    bodySizeCapBytes:
      parseOptionalNumber("CONNECTORS_WEBHOOK_BODY_SIZE_CAP_BYTES", process.env.CONNECTORS_WEBHOOK_BODY_SIZE_CAP_BYTES) ??
      DEFAULT_BODY_SIZE_CAP_BYTES,
    batch: {
      enabled: enabledUnlessLiterallyFalse(process.env.CONNECTORS_WEBHOOK_BATCH_ENABLED),
      maxItems: parseOptionalNumber("CONNECTORS_WEBHOOK_BATCH_MAX_ITEMS", process.env.CONNECTORS_WEBHOOK_BATCH_MAX_ITEMS) ?? DEFAULT_BATCH_MAX_ITEMS,
    },
    signingEncryptionKey: loadSigningEncryptionKey(),
    manifestReconciliation: {
      enabled: enabledUnlessLiterallyFalse(process.env.CONNECTORS_WEBHOOK_MANIFEST_RECONCILIATION_ENABLED),
    },
    manifest: {
      maxItems: parseOptionalNumber("CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS", process.env.CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS) ?? DEFAULT_MANIFEST_MAX_ITEMS,
    },
  };
}

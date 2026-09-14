// WebhookContainer entity (spec-webhook-connector.md "Container config — DB-
// backed, management-plane-managed"). Plain data only (architecture rule 4)
// — no DB/HTTP types; `adapters/postgres` maps to/from the real
// `webhook_container` row, `adapters/http` maps to/from the raw HTTP
// request, neither type ever crosses into this file.

import type { DocumentFormat } from "@knowhow/connectors-runtime";

import type { FieldMapping } from "./field-mapping.js";

/**
 * `format` is fixed at container-config time to the three formats an
 * arbitrary payload can plausibly self-describe as — deliberately a NARROWER
 * union than the full `DocumentFormat` the SPI carries (`code`/`thread` are
 * pull-source-specific; spec: "arbitrary payloads don't self-describe their
 * format the way a source-specific API response does"). Structurally a
 * subset of `DocumentFormat`, so a `WebhookContainerFormat` value is always
 * assignable where a `DocumentFormat` is expected (`payload-mapper.ts`'s
 * `SourceDocument.format`) with no cast needed.
 */
export type WebhookContainerFormat = Extract<DocumentFormat, "markdown" | "plaintext" | "html">;

/**
 * The four-tier sensitivity scale (spec-fact-context.md axis 4). Copied
 * verbatim from `packages/identity/src/domain/principal.ts`'s `AccessLevel`
 * and `packages/indexing/src/domain/dtos.ts`'s `Sensitivity` — re-declared,
 * not imported, since `connectors/webhook` has no module-graph edge to
 * either `identity/`'s domain internals or `indexing/` (tools/module-
 * graph.json only declares `connectors/webhook → connectors-runtime` and
 * `connectors/webhook → identity`, the latter for `IdentityResolver`
 * resolution only) — the same "copied verbatim, per the header comment"
 * convention `packages/accounts/src/adapters/http/contract.ts` already
 * documents for its own `AccessLevelDto`.
 */
export type WebhookSensitivity = "public" | "internal" | "restricted" | "confidential";

/**
 * The three-tier trust scale (spec-fact-context.md axis 4: "authoritative >
 * standard > informal", `trust_tier SMALLINT ... CHECK (trust_tier IN (1, 2,
 * 3))"). `3` (informal) is this connector's default, the same reasoning
 * `slack/` already applies to an arbitrary chat feed (spec: "an arbitrary
 * automation feed is closer to chat than to an official curated space").
 */
export type WebhookTrustTier = 1 | 2 | 3;

export type WebhookContainerStatus = "active" | "disabled";

/** The default HMAC replay-window tolerance (plan-webhook-completion.md
 *  Phase 2 Assumptions: "Default tolerance: 300 seconds") — mirrors the
 *  `signing_tolerance_seconds` DB column's own `DEFAULT 300`. Domain-owned
 *  (not app- or adapter-owned) so both `app/create-webhook-container.ts`
 *  (defaulting a create/update input's omitted `signingToleranceSeconds`)
 *  and `adapters/postgres/pg-webhook-container-store.ts` (defaulting an
 *  omitted `CreateWebhookContainerRecord.signingToleranceSeconds` for
 *  test call sites that construct one directly) can depend on the SAME
 *  constant without either importing the other's layer (architecture rule
 *  2 — infrastructure depends on domain, never the reverse). */
export const DEFAULT_SIGNING_TOLERANCE_SECONDS = 300;

export interface WebhookContainer {
  readonly tenantId: string;
  readonly id: string;
  /** Human label, shown in the (future) management UI. */
  readonly name: string;
  readonly fieldMapping: FieldMapping;
  readonly format: WebhookContainerFormat;
  /** Fact-context defaults — "population at ingest", same contract as every
   *  other connector (spec-fact-context.md). Never empty (write-time
   *  validated). */
  readonly scopes: readonly string[];
  readonly trustTier: WebhookTrustTier;
  readonly sensitivity: WebhookSensitivity;
  /** `'disabled'` is the pause switch (spec "Container config": makes the
   *  receiver return `401` for this container's tokens without revoking
   *  them) — distinct from token revocation, which lives in `identity/`. */
  readonly status: WebhookContainerStatus;
  /** HMAC signature verification (plan-webhook-completion.md Phase 2) —
   *  reversibly AES-256-GCM encrypted via `@knowhow/crypto`, never hashed
   *  (same pattern `knowhow-enterprise`'s `tier1_sso.oidc_config.
   *  client_secret_ciphertext` uses for its own OIDC client secret,
   *  formerly `accounts.oidc_config` before its Phase 3–4 extraction).
   *  `null` means "no signing secret configured": `ReceiveWebhook` skips
   *  verification entirely for this container, unchanged pre-Phase-2
   *  behavior. */
  readonly signingSecretCiphertext: Buffer | null;
  /** The request header carrying `t=<ts>,v1=<hex>` (e.g.
   *  "x-webhook-signature"). `null` alongside a `null` ciphertext for an
   *  unconfigured container; write-time validation requires it whenever a
   *  signing secret is set. */
  readonly signingHeaderName: string | null;
  /** Replay-window tolerance in seconds — always a positive integer
   *  (DB `CHECK`), defaulting to 300 (5 minutes) when not explicitly
   *  overridden at write time. */
  readonly signingToleranceSeconds: number;
  /** Manifest reconciliation opt-in (plan-webhook-completion.md Phase 4;
   *  spec-webhook-connector.md decision log #5). `true` requires a signing
   *  secret to already be configured — enforced at two layers: the app-level
   *  pre-check (`validateWebhookContainerFields`) and the DB `CHECK`
   *  constraint `full_sync_requires_signing` (migration `0004`), the actual
   *  source of truth. `NOT NULL DEFAULT false` — every existing container
   *  silently keeps "no full-sync manifest accepted" behavior. */
  readonly fullSyncEnabled: boolean;
  /** The manifest-reconciliation quarter of the health surface — written by
   *  `DeliverManifestReconciliations`' `onReconciliationCompleted` bridge
   *  (composition root) via `WebhookContainerStore.recordReconciliationCompleted`,
   *  never by `CreateWebhookContainer`/`UpdateWebhookContainer`. `null` means
   *  "no reconciliation has ever completed for this container." */
  readonly lastReconciliationAt: string | null;
  /** The completed reconciliation's delete count — `null` alongside a `null`
   *  `lastReconciliationAt` (never completed) or when the last completion was
   *  itself a failure with `error` set. */
  readonly lastReconciliationDeletedCount: number | null;
  /** The last reconciliation's error message, if the completion that produced
   *  `lastReconciliationAt` was a quarantine rather than a success — `null` on
   *  a successful completion. */
  readonly lastReconciliationError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

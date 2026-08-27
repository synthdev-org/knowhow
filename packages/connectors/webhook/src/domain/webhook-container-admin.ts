// WebhookContainerAdmin — driving port (architecture rule 3). The one narrow
// door `accounts/app`'s management-plane wrappers (Phase 3, not built here)
// call through — exactly as `accounts/app` already calls `identity/`'s
// `ApiKeyIssuer`/`Lister`/`Revoker` today (architecture rule 14: one narrow
// port per real consumer relationship, not a general-purpose interface).
// Implemented by `app/webhook-container-admin.ts`'s `WebhookContainerAdminService`,
// which composes this module's own `app/create-webhook-container.ts`,
// `app/update-webhook-container.ts`, `app/disable-webhook-container.ts` (rule
// 8 — composition, not inheritance) — all three hold this module's
// write-time validation logic; `accounts/app`'s wrappers (later) hold none of
// their own beyond CASL authorization (spec-webhook-connector.md "Where it
// fits": "connectors/webhook holds no authorization logic of its own").

import type { FieldMapping } from "./field-mapping.js";
import type { WebhookContainer, WebhookContainerFormat, WebhookSensitivity, WebhookTrustTier } from "./webhook-container.js";

/** Plain DTO in (architecture rule 10). */
export interface CreateWebhookContainerInput {
  readonly tenantId: string;
  readonly name: string;
  readonly fieldMapping: FieldMapping;
  readonly format: WebhookContainerFormat;
  readonly scopes: readonly string[];
  readonly trustTier: WebhookTrustTier;
  readonly sensitivity: WebhookSensitivity;
  /** HMAC signing secret, PLAINTEXT (plan-webhook-completion.md Phase 2) —
   *  write-only, never returned by any read path. Omitted means "no signing
   *  secret configured" (verification stays skipped for this container).
   *  Crosses this cross-module port as plaintext (mirrors `accounts/app`'s
   *  own `ConfigureOidcInput.clientSecret` convention at ITS boundary) —
   *  `CreateWebhookContainer` (app/) is where it gets encrypted, via the
   *  injected `SigningSecretCipher`, before ever reaching
   *  `WebhookContainerStore`. Write-time-validated (>= 16 chars) by
   *  `validateWebhookContainerFields`. */
  readonly signingSecret?: string;
  /** Header name carrying `t=<ts>,v1=<hex>` (e.g. "x-webhook-signature").
   *  Required (non-empty) whenever `signingSecret` is set — validated
   *  together by `validateWebhookContainerFields`. */
  readonly signingHeaderName?: string;
  /** Overrides the 300s default tolerance; must be a positive integer if
   *  given. */
  readonly signingToleranceSeconds?: number;
  /** Manifest reconciliation opt-in (plan-webhook-completion.md Phase 4).
   *  Omitted means `false` (unlike `trustTier`/`sensitivity`'s "must be
   *  explicit on update" rule below — a forgotten `fullSyncEnabled` fails
   *  CLOSED, never silently granting mass-deletion capability, so defaulting
   *  it is the safe direction, unlike defaulting a classification field to a
   *  less-restrictive value would be). `true` requires a signing secret to
   *  already be configured on the RESULTING row — write-time-validated by
   *  `validateWebhookContainerFields`, backstopped by the DB `CHECK`
   *  constraint `full_sync_requires_signing`. */
  readonly fullSyncEnabled?: boolean;
}

/**
 * A full replacement of every mutable field (mirrors
 * `WebhookContainerStore.update`'s own "never a partial patch" convention) —
 * `accounts/app`'s later wrapper is responsible for reading the current
 * container first if it wants PATCH-style semantics at its own transport
 * layer; this port itself takes the complete resulting state.
 */
export interface UpdateWebhookContainerInput {
  readonly tenantId: string;
  readonly id: string;
  readonly name: string;
  readonly fieldMapping: FieldMapping;
  readonly format: WebhookContainerFormat;
  readonly scopes: readonly string[];
  readonly trustTier: WebhookTrustTier;
  readonly sensitivity: WebhookSensitivity;
  /** Same plaintext-in-crosses-the-port contract as
   *  `CreateWebhookContainerInput.signingSecret` — see that field's own doc
   *  comment. NOTE (Phase 2 scope, deliberately deferred): because
   *  `WebhookContainerAdmin.update` is a full-replacement PATCH (this
   *  interface's own long-standing contract, unchanged by this phase — see
   *  `WebhookContainerStore.update`'s doc comment), an omitted
   *  `signingSecret` here means "no signing secret on the resulting row",
   *  the SAME full-replacement semantics every other field on this input
   *  already has — NOT "leave the existing secret unchanged". That
   *  read-then-write "leave unchanged" / `clearSigningSecret` semantic is
   *  explicitly Phase 4 work per docs/plans/plan-webhook-completion.md
   *  (it composes with the `fullSyncEnabled` invariant Phase 4 introduces,
   *  which needs `UpdateWebhookContainer` to read the current row first
   *  regardless); Phase 2 only needs the field itself to exist and be
   *  validated. */
  readonly signingSecret?: string;
  readonly signingHeaderName?: string;
  readonly signingToleranceSeconds?: number;
  /** plan-webhook-completion.md Phase 4 — same field/semantics as
   *  `CreateWebhookContainerInput.fullSyncEnabled`'s own doc comment, EXCEPT
   *  that on update an omitted value means "leave unchanged" only in the
   *  sense that `UpdateWebhookContainer.execute()` still needs the CURRENT
   *  row (via `WebhookContainerStore.findById`) to validate this field
   *  against the RESULTING signing-secret state (below) — the flag itself is
   *  still full-replacement (omitted = `false` on the resulting row, same as
   *  every update-time boolean/enum field on this input; there is no
   *  "leave the flag itself unchanged" affordance the way `signingSecret`
   *  has, since defaulting a forgotten `fullSyncEnabled` to `false` is
   *  already the safe direction — see that field's own doc comment above). */
  readonly fullSyncEnabled?: boolean;
  /** plan-webhook-completion.md Phase 4 — the explicit-null escape hatch for
   *  `signingSecret`'s "leave unchanged" default (see this interface's own
   *  header comment): `true` clears the container's signing secret/header/
   *  tolerance back to "no signing secret configured", the ONLY way to null
   *  an existing secret now that omitting `signingSecret` means "keep it".
   *  Ignored (treated as absent) when not exactly `true`. Mutually exclusive
   *  with `signingSecret` in intent (clearing wins if a caller somehow sends
   *  both) — `UpdateWebhookContainer.execute()`'s own doc comment covers the
   *  precedence. */
  readonly clearSigningSecret?: boolean;
}

export interface DisableWebhookContainerInput {
  readonly tenantId: string;
  readonly id: string;
}

export interface WebhookContainerAdmin {
  create(input: CreateWebhookContainerInput): Promise<WebhookContainer>;
  update(input: UpdateWebhookContainerInput): Promise<WebhookContainer>;
  /** The pause switch (spec "Container config") — sets `status = 'disabled'`,
   *  never deletes the row or touches `identity.webhook_token` (revocation is
   *  a distinct, `identity/`-owned action). Idempotent: disabling an
   *  already-disabled container succeeds silently (architecture rule 12 —
   *  port mutations must be safe to retry). */
  disable(input: DisableWebhookContainerInput): Promise<void>;
}

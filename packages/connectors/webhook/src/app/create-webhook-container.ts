// CreateWebhookContainer — implements `WebhookContainerAdmin.create` (spec-
// webhook-connector.md "Container config" — "Validation moves from boot time
// to write time": mapping paths syntactically valid, required mappings
// present, `scopes` non-empty, `trust_tier`/`sensitivity` in range —
// rejected HERE, at the management call, never discovered at first POST).
// Holds no authorization logic of its own — `accounts/app`'s later wrapper
// (Phase 3) is what CASL-gates a caller before ever reaching this class
// (spec "Where it fits").
//
// plan-webhook-completion.md Phase 2: also owns the ONE place a plaintext
// HMAC signing secret ever gets encrypted (mirrors `accounts/app`'s
// `ConfigureOidc` — "the app layer calls the crypto port and only the
// already-transformed value crosses into the repository port"). This class,
// not `WebhookContainerStore`, is the sole caller of
// `SigningSecretCipher.encrypt()` on the create path.

import { validateFieldMapping } from "../domain/field-mapping.js";
import { ValidationError } from "../domain/errors.js";
import type { SigningSecretCipher } from "../domain/signing-secret-cipher.js";
import type { CreateWebhookContainerInput } from "../domain/webhook-container-admin.js";
import { DEFAULT_SIGNING_TOLERANCE_SECONDS, type WebhookContainer, type WebhookSensitivity, type WebhookTrustTier } from "../domain/webhook-container.js";
import type { WebhookContainerStore } from "../domain/webhook-container-store.js";

const VALID_TRUST_TIERS: ReadonlySet<WebhookTrustTier> = new Set([1, 2, 3]);
const VALID_SENSITIVITIES: ReadonlySet<WebhookSensitivity> = new Set([
  "public",
  "internal",
  "restricted",
  "confidential",
]);

/** spec-webhook-connector.md "HMAC signing scheme" (decided) — "Minimum
 *  secret length 16 characters, enforced at write time." */
export const MIN_SIGNING_SECRET_LENGTH = 16;

export { DEFAULT_SIGNING_TOLERANCE_SECONDS };

/** The field set shared by `CreateWebhookContainer` and
 *  `UpdateWebhookContainer` — see `validateWebhookContainerFields`'s own doc
 *  comment for why `hasResultingSigningSecret` is a separate, caller-computed
 *  argument rather than a field on this shape. */
export interface WebhookContainerFieldInput {
  readonly name: string;
  readonly fieldMapping: CreateWebhookContainerInput["fieldMapping"];
  readonly scopes: readonly string[];
  readonly trustTier: WebhookTrustTier;
  readonly sensitivity: WebhookSensitivity;
  readonly signingSecret?: string;
  readonly signingHeaderName?: string;
  readonly signingToleranceSeconds?: number;
  readonly fullSyncEnabled?: boolean;
}

function validateBasicFields(input: WebhookContainerFieldInput): void {
  if (input.name.trim().length === 0) {
    throw new ValidationError("name", "must be a non-empty string");
  }
  validateFieldMapping(input.fieldMapping);
  if (input.scopes.length === 0) {
    throw new ValidationError("scopes", "must be non-empty");
  }
  if (!VALID_TRUST_TIERS.has(input.trustTier)) {
    throw new ValidationError("trustTier", "must be 1, 2, or 3");
  }
  if (!VALID_SENSITIVITIES.has(input.sensitivity)) {
    throw new ValidationError("sensitivity", "must be one of public, internal, restricted, confidential");
  }
}

/** plan-webhook-completion.md Phase 2 — HMAC signing fields.
 *
 * A secret with nowhere configured to look for its signature can never be
 * verified — required together, not independently optional. Checked in both
 * directions: a NEW secret supplied by this call must come with a header
 * (checked against this call's own raw input — a create/rotate always needs
 * both together, even though `UpdateWebhookContainer` resolves the header via
 * "leave unchanged" fallback only when NOT rotating); a header supplied by
 * this call is meaningless (and rejected) when the RESULTING row has no
 * signing secret at all, whether from this call or (on update) the current
 * row — `hasResultingSigningSecret`, not raw input, since that's the only way
 * `UpdateWebhookContainer`'s read-then-write resolution can be checked
 * correctly. */
function validateSecretLength(secret: string | undefined): void {
  if (secret !== undefined && secret.length < MIN_SIGNING_SECRET_LENGTH) {
    throw new ValidationError("signingSecret", `must be at least ${MIN_SIGNING_SECRET_LENGTH} characters`);
  }
}

function validateSigningFields(input: WebhookContainerFieldInput, hasResultingSigningSecret: boolean): void {
  const { signingSecret, signingHeaderName } = input;
  validateSecretLength(signingSecret);
  const headerBlank = signingHeaderName === undefined || signingHeaderName.trim().length === 0;
  if (signingHeaderName !== undefined && headerBlank) {
    throw new ValidationError("signingHeaderName", "must be a non-empty string");
  }
  if (signingSecret !== undefined && headerBlank) {
    throw new ValidationError("signingHeaderName", "is required when signingSecret is set");
  }
  if (!hasResultingSigningSecret && signingHeaderName !== undefined) {
    throw new ValidationError("signingHeaderName", "cannot be set unless a signing secret is configured");
  }
  validateTolerance(input.signingToleranceSeconds);
}

function validateTolerance(tolerance: number | undefined): void {
  if (tolerance !== undefined && (!Number.isInteger(tolerance) || tolerance <= 0)) {
    throw new ValidationError("signingToleranceSeconds", "must be a positive integer");
  }
}

/** Shared by `CreateWebhookContainer` and `UpdateWebhookContainer` — both
 *  validate the exact same field set at write time (spec: the same
 *  validation rule set applies to both calls).
 *
 * `hasResultingSigningSecret` (plan-webhook-completion.md Phase 4) is the
 * caller-computed answer to "does the RESULTING row have a signing secret" —
 * deliberately NOT inferred from `input.signingSecret` here, since on update
 * an omitted `signingSecret` can still mean "yes, the existing one persists"
 * (the "leave unchanged" read-then-write semantics `UpdateWebhookContainer`
 * resolves via `WebhookContainerStore.findById` before ever calling this
 * function). On create, the caller passes `input.signingSecret !== undefined`
 * directly (a create always starts from nothing, so this is simple — see
 * `CreateWebhookContainer.execute`'s own call site). */
export function validateWebhookContainerFields(input: WebhookContainerFieldInput, hasResultingSigningSecret: boolean): void {
  validateBasicFields(input);
  validateSigningFields(input, hasResultingSigningSecret);

  // plan-webhook-completion.md Phase 4 — the app-level pre-check half of the
  // HMAC-required-for-full-sync invariant (the DB CHECK constraint,
  // full_sync_requires_signing, is the actual backstop; this is the
  // friendly 400 before ever reaching Postgres).
  if (input.fullSyncEnabled === true && !hasResultingSigningSecret) {
    throw new ValidationError("fullSyncEnabled", "requires a signing secret to be configured");
  }
}

export interface CreateWebhookContainerDeps {
  webhookContainerStore: Pick<WebhookContainerStore, "insert">;
  /** Encrypts a plaintext `signingSecret` before it ever reaches
   *  `WebhookContainerStore` — see this file's header comment. Only
   *  `.encrypt` is used on the create path (never `.decrypt`). */
  signingSecretCipher: Pick<SigningSecretCipher, "encrypt">;
  /** Container refs reserved by push sources that never have a
   *  `webhook_container` row (spec-agent-notes.md D2; injected at the
   *  composition root, so this module never names `agent-notes`). A container
   *  whose name equals one is rejected, so no webhook admin/health row can
   *  shadow a reserved ref. Container ids are DB-generated UUIDs, so an id
   *  collision is structurally impossible; the name is the only
   *  caller-controlled string. */
  reservedContainerRefs?: readonly string[];
}

export class CreateWebhookContainer {
  constructor(private readonly deps: CreateWebhookContainerDeps) {}

  async execute(input: CreateWebhookContainerInput): Promise<WebhookContainer> {
    // A create always starts from nothing — "does the resulting row have a
    // signing secret" is simply "did THIS call supply one" (contrast
    // UpdateWebhookContainer.execute's richer resolution).
    validateWebhookContainerFields(input, input.signingSecret !== undefined);
    const name = input.name.trim().toLowerCase();
    if (this.deps.reservedContainerRefs?.some((ref) => ref.toLowerCase() === name)) {
      throw new ValidationError("name", "is a reserved container ref");
    }
    return this.deps.webhookContainerStore.insert({
      tenantId: input.tenantId,
      name: input.name,
      fieldMapping: input.fieldMapping,
      format: input.format,
      scopes: input.scopes,
      trustTier: input.trustTier,
      sensitivity: input.sensitivity,
      signingSecretCiphertext: input.signingSecret !== undefined ? this.deps.signingSecretCipher.encrypt(input.signingSecret) : null,
      signingHeaderName: input.signingHeaderName ?? null,
      signingToleranceSeconds: input.signingToleranceSeconds ?? DEFAULT_SIGNING_TOLERANCE_SECONDS,
      fullSyncEnabled: input.fullSyncEnabled ?? false,
    });
  }
}

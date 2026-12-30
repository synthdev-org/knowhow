// UpdateWebhookContainer — implements `WebhookContainerAdmin.update`. Same
// write-time validation as `CreateWebhookContainer` (spec "Container config"),
// plus a `WebhookContainerNotFoundError` when the referenced `(tenantId, id)`
// has no row (the management-call error taxonomy's `404` row).
//
// plan-webhook-completion.md Phase 2 (original scope): `signingSecret` was
// full-replacement here, same as every other field on this input.
//
// plan-webhook-completion.md Phase 4 (this revision) — the one explicit,
// documented exception to `WebhookContainerAdmin.update`'s otherwise
// full-replacement semantics (see the plan's "Assumptions" section): an
// omitted `signingSecret` now means "leave the existing signing
// configuration unchanged", resolved via a read of the current row
// (`WebhookContainerStore.findById`) before validating field shape — a `404`
// on the read is deferred until AFTER `validateWebhookContainerFields` runs,
// though, so a request with both an invalid field and a nonexistent id still
// gets the same `400 validation_failed` a lookup-free call would give;
// `clearSigningSecret: true` is the only explicit way to null the secret.
// This same read is also what lets the `fullSyncEnabled` invariant (a
// signing secret must exist on the RESULTING row, not just this call's own
// input) be validated correctly even when the secret in question isn't being
// touched by this particular update call. The DB `CHECK` constraint
// (`full_sync_requires_signing`, migration `0004`) remains the actual
// backstop against the documented last-write-wins race between two
// concurrent updates to the same container — this file does not add
// optimistic locking, only the read-then-decide logic described above.

import { validateWebhookContainerFields, DEFAULT_SIGNING_TOLERANCE_SECONDS } from "./create-webhook-container.js";
import { WebhookContainerNotFoundError } from "../domain/errors.js";
import type { SigningSecretCipher } from "../domain/signing-secret-cipher.js";
import type { UpdateWebhookContainerInput } from "../domain/webhook-container-admin.js";
import type { WebhookContainer } from "../domain/webhook-container.js";
import type { WebhookContainerStore } from "../domain/webhook-container-store.js";

/** The three mutually exclusive intents for the signing configuration on an
 *  update call (see this file's header comment): explicit clear wins over
 *  everything else if a caller somehow sends both `clearSigningSecret` and
 *  `signingSecret`; otherwise a provided `signingSecret` means "rotate";
 *  otherwise (both omitted) means "leave unchanged". */
type SigningSecretIntent = "clear" | "rotate" | "unchanged";

function resolveSigningSecretIntent(input: UpdateWebhookContainerInput): SigningSecretIntent {
  if (input.clearSigningSecret === true) return "clear";
  if (input.signingSecret !== undefined) return "rotate";
  return "unchanged";
}

/** Resolved BEFORE validation so the fullSyncEnabled invariant can be checked
 *  against the RESULTING row, not just this call's own input. A `current ===
 *  null` miss (container doesn't exist) falls back to the same "no secret"
 *  default a fresh container would carry — the 404 the caller throws once
 *  `current` is known to be `null` is what ultimately surfaces that case;
 *  this is only reached when validation also needs an answer. */
function resolveHasResultingSigningSecret(intent: SigningSecretIntent, current: WebhookContainer | null): boolean {
  if (intent === "clear") return false;
  if (intent === "rotate") return true;
  return (current?.signingSecretCiphertext ?? null) !== null;
}

/** A caller may still tweak the header name/tolerance while leaving the
 *  secret itself unchanged (e.g. renaming the header without rotating the
 *  secret) — each resolved independently, falling back to the CURRENT row's
 *  value (never a bare default) only in the "leave unchanged" case. Only
 *  called once `current` is confirmed non-null (the 404 case is handled by
 *  the caller before this runs). */
function resolveSigningConfig(
  intent: SigningSecretIntent,
  input: UpdateWebhookContainerInput,
  current: WebhookContainer,
  signingSecretCipher: Pick<SigningSecretCipher, "encrypt">,
): {
  signingSecretCiphertext: Buffer | null;
  signingHeaderName: string | null;
  signingToleranceSeconds: number;
} {
  if (intent === "clear") {
    return {
      signingSecretCiphertext: null,
      signingHeaderName: null,
      signingToleranceSeconds: DEFAULT_SIGNING_TOLERANCE_SECONDS,
    };
  }
  if (intent === "rotate") {
    return {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- `rotate` is only resolved when `input.signingSecret !== undefined`.
      signingSecretCiphertext: signingSecretCipher.encrypt(input.signingSecret!),
      ...headerAndTolerance(input, null, DEFAULT_SIGNING_TOLERANCE_SECONDS),
    };
  }
  return {
    signingSecretCiphertext: current.signingSecretCiphertext,
    ...headerAndTolerance(input, current.signingHeaderName, current.signingToleranceSeconds),
  };
}

function headerAndTolerance(
  input: UpdateWebhookContainerInput,
  headerFallback: string | null,
  toleranceFallback: number,
): { signingHeaderName: string | null; signingToleranceSeconds: number } {
  return {
    signingHeaderName: input.signingHeaderName ?? headerFallback,
    signingToleranceSeconds: input.signingToleranceSeconds ?? toleranceFallback,
  };
}

export interface UpdateWebhookContainerDeps {
  /** Widened to include `findById` (plan-webhook-completion.md Phase 4) — see
   *  this file's header comment for why the read-then-write logic needs it. */
  webhookContainerStore: Pick<WebhookContainerStore, "update" | "findById">;
  /** Same role as `CreateWebhookContainerDeps.signingSecretCipher` — only
   *  `.encrypt` is used on the update path (never `.decrypt`). */
  signingSecretCipher: Pick<SigningSecretCipher, "encrypt">;
}

export class UpdateWebhookContainer {
  constructor(private readonly deps: UpdateWebhookContainerDeps) {}

  async execute(input: UpdateWebhookContainerInput): Promise<WebhookContainer> {
    // Read precedes validation (the signing-secret invariant needs the resulting row), but NotFound is thrown only after
    // field validation so invalid input still yields 400 before 404.
    const current = await this.deps.webhookContainerStore.findById(input.tenantId, input.id);

    const intent = resolveSigningSecretIntent(input);
    const hasResultingSigningSecret = resolveHasResultingSigningSecret(intent, current);

    // Clearing wins: supplied signingSecret/HeaderName are discarded, so they must not be pairing-validated.
    validateWebhookContainerFields(
      intent === "clear" ? { ...input, signingSecret: undefined, signingHeaderName: undefined } : input,
      hasResultingSigningSecret,
    );

    if (current === null) {
      throw new WebhookContainerNotFoundError(input.id);
    }

    const { signingSecretCiphertext, signingHeaderName, signingToleranceSeconds } = resolveSigningConfig(
      intent,
      input,
      current,
      this.deps.signingSecretCipher,
    );

    const updated = await this.deps.webhookContainerStore.update({
      tenantId: input.tenantId,
      id: input.id,
      name: input.name,
      fieldMapping: input.fieldMapping,
      format: input.format,
      scopes: input.scopes,
      trustTier: input.trustTier,
      sensitivity: input.sensitivity,
      signingSecretCiphertext,
      signingHeaderName,
      signingToleranceSeconds,
      // Full-replacement: omission is `false` (the safe direction).
      fullSyncEnabled: input.fullSyncEnabled ?? false,
    });
    if (updated === null) {
      // Race: row vanished between findById and update().
      throw new WebhookContainerNotFoundError(input.id);
    }
    return updated;
  }
}

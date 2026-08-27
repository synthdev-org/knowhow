// accounts/app's thin authorize-then-delegate wrapper around
// connectors/webhook's WebhookContainerAdmin.create port
// (spec-webhook-connector.md "Container config" — the API-key management
// model extended to webhook containers; plan-deliver-webhook-connector.md
// "Phase 3" — no new authorization or validation logic lives here,
// connectors/webhook/app's CreateWebhookContainer already holds all
// write-time validation, per its own header comment).
//
// Naming-collision note (task instructions, mirrors issue-api-key.ts's own
// precedent): connectors/webhook/'s own barrel exports a class ALSO named
// `CreateWebhookContainer` (the WebhookContainerAdmin implementation this
// wrapper delegates to, with a different shape). accounts/'s own class here
// is named `CreateAccountWebhookContainer` in this module's barrel to keep
// both importable in the same file without an alias.

import type {
  FieldMapping,
  WebhookContainer,
  WebhookContainerAdmin,
  WebhookContainerFormat,
  WebhookSensitivity,
  WebhookTrustTier,
} from "@knowhow/connectors-webhook";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface CreateAccountWebhookContainerDeps {
  webhookContainerAdmin: WebhookContainerAdmin;
}

export interface CreateAccountWebhookContainerInput {
  actingRole: Role;
  tenantId: string;
  name: string;
  fieldMapping: FieldMapping;
  format: WebhookContainerFormat;
  scopes: readonly string[];
  trustTier: WebhookTrustTier;
  sensitivity: WebhookSensitivity;
  /** plan-webhook-completion.md Phase 2 — HMAC signing fields, passed
   *  straight through (plaintext) to `WebhookContainerAdmin.create`, which
   *  owns encryption/validation. See that port's own
   *  `CreateWebhookContainerInput.signingSecret` doc comment. */
  signingSecret?: string;
  signingHeaderName?: string;
  signingToleranceSeconds?: number;
  /** plan-webhook-completion.md Phase 4 — passed straight through
   *  (plaintext-adjacent boolean, no transformation needed here) to
   *  `WebhookContainerAdmin.create`, which owns validation against the
   *  HMAC-required-for-full-sync invariant. */
  fullSyncEnabled?: boolean;
}

export class CreateAccountWebhookContainer {
  constructor(private readonly deps: CreateAccountWebhookContainerDeps) {}

  async execute(input: CreateAccountWebhookContainerInput): Promise<WebhookContainer> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "WebhookContainer");
    return this.deps.webhookContainerAdmin.create({
      tenantId: input.tenantId,
      name: input.name,
      fieldMapping: input.fieldMapping,
      format: input.format,
      scopes: input.scopes,
      trustTier: input.trustTier,
      sensitivity: input.sensitivity,
      signingSecret: input.signingSecret,
      signingHeaderName: input.signingHeaderName,
      signingToleranceSeconds: input.signingToleranceSeconds,
      fullSyncEnabled: input.fullSyncEnabled,
    });
  }
}

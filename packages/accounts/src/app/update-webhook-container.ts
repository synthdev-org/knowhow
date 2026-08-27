// accounts/app's thin authorize-then-delegate wrapper around
// connectors/webhook's WebhookContainerAdmin.update port. Same pattern as
// create-webhook-container.ts — see its header comment for the naming-
// collision rationale (connectors/webhook's own barrel exports a class ALSO
// named `UpdateWebhookContainer`, so this wrapper is named
// `UpdateAccountWebhookContainer`). `WebhookContainerAdmin.update` takes a
// full replacement of every mutable field, not a partial patch (per its own
// doc comment) — this wrapper passes the caller's input straight through
// without merging against the current row; a future transport layer is
// responsible for reading-then-patching if it wants PATCH semantics.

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

export interface UpdateAccountWebhookContainerDeps {
  webhookContainerAdmin: WebhookContainerAdmin;
}

export interface UpdateAccountWebhookContainerInput {
  actingRole: Role;
  tenantId: string;
  id: string;
  name: string;
  fieldMapping: FieldMapping;
  format: WebhookContainerFormat;
  scopes: readonly string[];
  trustTier: WebhookTrustTier;
  sensitivity: WebhookSensitivity;
  /** plan-webhook-completion.md Phase 2 — same full-replacement caveat as
   *  `WebhookContainerAdmin.update`'s own `signingSecret` field: omitted
   *  means "no secret on the resulting row", NOT "leave unchanged" (that
   *  richer semantic is explicitly Phase 4 scope). */
  signingSecret?: string;
  signingHeaderName?: string;
  signingToleranceSeconds?: number;
  /** plan-webhook-completion.md Phase 4 — the explicit-null escape hatch for
   *  `signingSecret`'s "leave unchanged" default (see
   *  `WebhookContainerAdmin.update`'s own `UpdateWebhookContainerInput`
   *  doc comment in `@knowhow/connectors-webhook`). */
  clearSigningSecret?: boolean;
  /** plan-webhook-completion.md Phase 4 — same pass-through convention as
   *  `create-webhook-container.ts`'s own `fullSyncEnabled` field. */
  fullSyncEnabled?: boolean;
}

export class UpdateAccountWebhookContainer {
  constructor(private readonly deps: UpdateAccountWebhookContainerDeps) {}

  async execute(input: UpdateAccountWebhookContainerInput): Promise<WebhookContainer> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "WebhookContainer");
    return this.deps.webhookContainerAdmin.update({
      tenantId: input.tenantId,
      id: input.id,
      name: input.name,
      fieldMapping: input.fieldMapping,
      format: input.format,
      scopes: input.scopes,
      trustTier: input.trustTier,
      sensitivity: input.sensitivity,
      signingSecret: input.signingSecret,
      signingHeaderName: input.signingHeaderName,
      signingToleranceSeconds: input.signingToleranceSeconds,
      clearSigningSecret: input.clearSigningSecret,
      fullSyncEnabled: input.fullSyncEnabled,
    });
  }
}

// CreateConfluenceExportConfig — implements `ConfluenceExportConfigAdmin.create`
// (docs/plans/plan-complete-wiki.md Phase 4: "each owning its own validation
// — baseUrl a valid https:// URL, spaceKey/rootPageId non-empty, apiToken
// (if set) >= 16 characters — mirrors create-webhook-container.ts's
// validateWebhookContainerFields shape"). Holds no authorization logic of
// its own — `accounts/app`'s wrapper (this same phase) is what CASL-gates a
// caller before ever reaching this class, same "connectors/webhook holds no
// authorization logic of its own" discipline spec-webhook-connector.md's
// "Where it fits" already established.
//
// Also owns the ONE place a plaintext Confluence API token ever gets
// encrypted on the create path (mirrors `CreateWebhookContainer`'s identical
// role for `signingSecret` — "the app layer calls the crypto port and only
// the already-transformed value crosses into the repository port").

import { ValidationError } from "./errors.js";
import type { ConfluenceExportCredentialCipher } from "../domain/confluence-export-credential-cipher.js";
import type {
  ConfluenceExportConfig,
  ConfluenceExportConfigStore,
  CreateConfluenceExportConfigInput,
} from "../domain/confluence-export-config.js";

/** No spec-fixed default the way `MIN_SIGNING_SECRET_LENGTH` (16) already
 *  is for webhook signing secrets — reusing the SAME number is a deliberate
 *  consistency choice, not a coincidence: both are write-once management-
 *  plane credentials with no other length requirement fixed anywhere else in
 *  this repo. */
export const MIN_API_TOKEN_LENGTH = 16;

/** Shared by `CreateConfluenceExportConfig` and `UpdateConfluenceExportConfig`
 *  — both validate the exact same field set at write time. `apiToken`'s
 *  length is checked here "if set" only (mirrors
 *  `validateWebhookContainerFields`'s identical treatment of
 *  `signingSecret`) — CALLERS are responsible for enforcing whether
 *  `apiToken` is REQUIRED for their own operation (`CreateConfluenceExportConfig
 *  .execute` does so directly below, since the NOT NULL `api_token_ciphertext`
 *  column means a create can never omit it — see domain/
 *  confluence-export-config.ts's own header comment; `UpdateConfluenceExportConfig`
 *  deliberately does NOT, since an update may legitimately omit it to mean
 *  "leave unchanged"). */
export function validateConfluenceExportConfigFields(input: {
  readonly baseUrl: string;
  readonly spaceKey: string;
  readonly rootPageId: string;
  readonly apiToken?: string;
}): void {
  if (!/^https:\/\/.+/.test(input.baseUrl)) {
    throw new ValidationError("baseUrl", "must be a valid https:// URL");
  }
  if (input.spaceKey.trim().length === 0) {
    throw new ValidationError("spaceKey", "must be a non-empty string");
  }
  if (input.rootPageId.trim().length === 0) {
    throw new ValidationError("rootPageId", "must be a non-empty string");
  }
  if (input.apiToken !== undefined && input.apiToken.trim().length < MIN_API_TOKEN_LENGTH) {
    throw new ValidationError("apiToken", `must be at least ${MIN_API_TOKEN_LENGTH} characters`);
  }
}

export interface CreateConfluenceExportConfigDeps {
  confluenceExportConfigStore: Pick<ConfluenceExportConfigStore, "insert">;
  /** Encrypts a plaintext `apiToken` before it ever reaches
   *  `ConfluenceExportConfigStore`. Only `.encrypt` is used on the create
   *  path (never `.decrypt`). */
  confluenceExportCredentialCipher: Pick<ConfluenceExportCredentialCipher, "encrypt">;
}

export class CreateConfluenceExportConfig {
  constructor(private readonly deps: CreateConfluenceExportConfigDeps) {}

  async execute(input: CreateConfluenceExportConfigInput): Promise<ConfluenceExportConfig> {
    validateConfluenceExportConfigFields(input);
    // Required on create — the NOT NULL api_token_ciphertext column has no
    // "unconfigured" state (domain/confluence-export-config.ts's own header
    // comment); an empty/whitespace-only value is rejected here rather than
    // silently encrypted into a useless ciphertext.
    const trimmedApiToken = input.apiToken.trim();
    if (trimmedApiToken.length === 0) {
      throw new ValidationError("apiToken", "is required");
    }

    return this.deps.confluenceExportConfigStore.insert({
      tenantId: input.tenantId,
      baseUrl: input.baseUrl,
      spaceKey: input.spaceKey,
      rootPageId: input.rootPageId,
      // Encrypt the TRIMMED value, matching what `validateConfluenceExportConfigFields`
      // actually length-checked (bug found by wiki bug-hunting, 2026-09-06): encrypting
      // the raw, untrimmed `input.apiToken` let a copy-paste artifact (leading/trailing
      // whitespace or a trailing newline) pass validation but get stored verbatim, so
      // every subsequent RunConfluenceExport call sent a malformed Bearer token and
      // failed auth forever, with no way for the admin to tell why since the plaintext
      // token is never re-displayed anywhere.
      apiTokenCiphertext: this.deps.confluenceExportCredentialCipher.encrypt(trimmedApiToken),
    });
  }
}

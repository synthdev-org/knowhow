// The single source of truth for accounts/adapters/http's route DTOs
// (docs/plans/plan-management-plane.md §2 D11 / §3.3): plain `interface`s
// plus zod request schemas. `packages/admin` imports this file with
// `import type` only (no zod runtime shipped to the browser bundle) —
// `packages/accounts/package.json`'s `"./http-contract"` export subpath is
// what makes that a *declared* export rather than a deep import
// (architecture rule 14).
//
// This file imports NOTHING from `accounts/domain` or `accounts/app`
// (architecture rule 4 — a pure boundary artifact). Every shape below is
// re-declared verbatim rather than reused, per the work package brief:
// `MemberDto` copies `MemberSummary`'s fields from
// `packages/accounts/src/app/list-members.ts` (via `domain/user.ts`), and
// the role/access-level unions copy `Role` (`domain/role.ts`) and
// `AccessLevel` (`packages/identity/src/domain/principal.ts`) verbatim.
// Handlers (WP3-WP5) map field-by-field between these DTOs and the real
// domain/app types — that mapping is the adapter's only logic.
import { z } from "zod";

import { normalizeDefaultScopes } from "@knowhow/identity/default-scopes";
import { MIN_SIGNING_SECRET_LENGTH } from "@knowhow/connectors-webhook";
import { MIN_API_TOKEN_LENGTH } from "@knowhow/wiki";

import { ISO_UTC } from "../../domain/audit-event.js";
import { GROUPS_CLAIM_PATTERN } from "../../domain/groups-claim.js";
import { MAX_CONTAINER_KEY_LENGTH } from "../../domain/indexing-policy-limits.js";

// --- Shared literal unions, copied verbatim (see header comment) ---------

/** Copied from `packages/accounts/src/domain/role.ts`'s `Role`. */
export type RoleDto = "admin" | "member";

/** Copied from `packages/identity/src/domain/principal.ts`'s `AccessLevel`. */
export type AccessLevelDto = "public" | "internal" | "restricted" | "confidential";

// --- POST /api/accounts/register ------------------------------------------

export const registerRequestSchema = z.object({
  companyKey: z.string().min(1),
  companyName: z.string().min(1),
  adminEmail: z.string().min(1),
  adminPassword: z.string().min(1),
});
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export interface RegisterResponse {
  userId: string;
  tenantId: string;
  role: "admin";
}

// --- GET /api/accounts/install ------------------------------------------------

export interface InstallStatusResponse {
  /** Any user exists: the install has been claimed (plan-first-run.md). */
  claimed: boolean;
  /** `ACCOUNTS_PUBLIC_SIGNUP_ENABLED`; `false` means the claim route answers 404. */
  signupEnabled: boolean;
}

// --- POST /api/accounts/login ----------------------------------------------

export const loginRequestSchema = z.object({
  email: z.string().min(1),
  password: z.string().min(1),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export interface LoginResponse {
  userId: string;
  tenantId: string;
  role: RoleDto;
}

// --- GET /api/accounts/session ----------------------------------------------

export interface SessionResponse {
  userId: string;
  tenantId: string;
  role: RoleDto;
  /** `false` when the server runs with PROJECTS_ENABLED off, so the admin nav can hide Projects. Absent from older servers. */
  projectsEnabled?: boolean;
  /** Phase 8: which credentialed source types this server offers (a registered descriptor each). Absent = none. */
  credentialedSources?: { confluence: boolean; slack: boolean; github: boolean };
  /** `false` unless the conventions sourced-rules routes are wired (CONVENTIONS_RULES_ENABLED), so the admin nav can hide the rules queue. Absent from older servers. */
  conventionRulesEnabled?: boolean;
  /** `false` unless AGENT_NOTES_ENABLED, so the admin nav can hide Agent keys. Absent from older servers. */
  agentNotesEnabled?: boolean;
  /** `false` unless the memory-costing routes are wired (shared-memory observations on), so the admin nav can hide Memory costing. Absent from older servers. */
  observationsEnabled?: boolean;
}

// --- GET /api/accounts/csrf --------------------------------------------------

export interface CsrfResponse {
  csrfToken: string;
}

// --- POST /api/accounts/invitations/accept ----------------------------------

export const acceptInvitationRequestSchema = z.object({
  token: z.string().min(1),
  password: z.string().min(1),
});
export type AcceptInvitationRequest = z.infer<typeof acceptInvitationRequestSchema>;

export interface AcceptInvitationResponse {
  userId: string;
  tenantId: string;
  role: RoleDto;
}

// --- POST /api/accounts/password-reset/request ------------------------------

export const passwordResetRequestBodySchema = z.object({
  email: z.string().min(1),
});
export type PasswordResetRequestBody = z.infer<typeof passwordResetRequestBodySchema>;

// --- POST /api/accounts/password-reset/confirm -------------------------------

export const passwordResetConfirmBodySchema = z.object({
  token: z.string().min(1),
  newPassword: z.string().min(1),
});
export type PasswordResetConfirmBody = z.infer<typeof passwordResetConfirmBodySchema>;

// --- GET /api/accounts/members ------------------------------------------------

/** Mirrors `accounts/app/list-members.ts`'s `MemberSummary` fields exactly
 * (id, email, role, status, createdAt, updatedAt) — `tenantId` is omitted
 * here since it is never caller-supplied and would be redundant with the
 * session it was resolved from. */
export interface MemberDto {
  id: string;
  email: string;
  role: RoleDto;
  status: "active" | "suspended";
  createdAt: string;
  updatedAt: string;
}

export interface ListMembersResponse {
  members: MemberDto[];
}

// --- POST /api/accounts/members/invite -----------------------------------------

export const inviteMemberRequestSchema = z.object({
  email: z.string().min(1),
  role: z.enum(["admin", "member"]),
});
export type InviteMemberRequest = z.infer<typeof inviteMemberRequestSchema>;

export interface InviteMemberResponse {
  invitationId: string;
}

// --- PATCH /api/accounts/members/{userId}/role -----------------------------------

export const changeRoleRequestSchema = z.object({
  role: z.enum(["admin", "member"]),
});
export type ChangeRoleRequest = z.infer<typeof changeRoleRequestSchema>;

// --- api-keys ------------------------------------------------------------------

/** NO `tenantId`, NO `keyHash` — see identity's own `ApiKeySummary` header
 * comment for why those never cross this boundary. */
export interface ApiKeyDto {
  id: string;
  accessLevel: AccessLevelDto;
  subject: string;
  /** Copied from `packages/identity/src/domain/api-key-store.ts`'s `ApiKeyStatus`. */
  status: "active" | "revoked";
  createdAt: string;
  lastUsedAt: string | null;
  /** Present only when the key carries a default scope set (ranking/annotation only, INV-S9). */
  defaultScopes?: string[];
}

export interface ListApiKeysResponse {
  apiKeys: ApiKeyDto[];
}

export const issueApiKeyRequestSchema = z.object({
  accessLevel: z.enum(["public", "internal", "restricted", "confidential"]),
  subject: z.string().min(1),
  // Phase 7 (plan-rag-gaps-2026-12.md): optional credential-default scope tags, validated by identity's own limits.
  defaultScopes: z
    .array(z.string())
    .optional()
    .superRefine((scopes, ctx) => {
      if (scopes === undefined) return;
      try {
        normalizeDefaultScopes(scopes);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "invalid defaultScopes" });
      }
    }),
});
export type IssueApiKeyRequest = z.infer<typeof issueApiKeyRequestSchema>;

/** `token` is the raw, shown-once key — present ONLY in this one response
 * shape, never in `ApiKeyDto` (D13 — a shown-once key is never logged, and
 * never re-served on a subsequent `GET /api-keys`). */
export interface IssueApiKeyResponse {
  id: string;
  token: string;
  accessLevel: AccessLevelDto;
  subject: string;
}

// --- oauth-clients (docs/plans/plan-oidc-machine-credentials.md Phase 3;
// spec-oidc-machine-credentials.md Decision 8) -----------------------------

/** NO `tenantId` (same redaction discipline as `ApiKeyDto`), NO `proofToken`
 * field anywhere — the admin-submitted proof token (Decision 9) is verified
 * once, in-request, and never persisted, so there is nothing to echo back.
 * `lastVerificationError`/`lastVerificationErrorAt` are the two
 * operational-visibility fields beyond the PRD's own `OAuthClientDto`
 * sketch — a `plan-review` finding closing the gap that a registered issuer
 * going permanently unreachable was otherwise invisible in the admin UI
 * (mirrors `spec-connector-health.md`'s established health-signal
 * precedent); sourced from identity/'s `OAuthClientRecord.lastVerification-
 * Error`/`.lastVerificationErrorAt`, which `PgOAuthClientLister.list()` is
 * the one read path that actually populates (see that type's own doc
 * comment) — `undefined` there maps to `null` here, never omitted, so a
 * caller doesn't have to distinguish "never checked" from "not present". */
export interface OAuthClientDto {
  id: string;
  issuer: string;
  clientId: string;
  accessLevel: AccessLevelDto;
  /** Copied from `packages/identity/src/domain/oauth-client.ts`'s
   * `OAuthClientStatus`. */
  status: "active" | "revoked";
  createdAt: string;
  lastVerificationError: string | null;
  lastVerificationErrorAt: string | null;
}

export interface ListOAuthClientsResponse {
  oauthClients: OAuthClientDto[];
  /** Mirrors the composition root's `IDENTITY_OAUTH_ENABLED` (code-review
   * finding): registration/list/revoke are always wired regardless of this
   * flag (this file's own header comment references `OAuthClientHandlerDeps`'s
   * doc comment for why), but a client registered while `false` can never
   * actually authenticate — mcp-server's resolve-time dispatch never gets an
   * `oauth` entry. Lets the admin UI warn instead of registering silently
   * into a dead end. */
  oauthResolutionEnabled: boolean;
}

/** `proofToken` is Decision 9's proof-of-possession requirement — a real,
 * currently-valid access token the admin obtained out of band from their own
 * machine client's normal client-credentials exchange against the issuer.
 * Verified once, in-request, then discarded — never part of `OAuthClientDto`
 * above. */
export const registerOAuthClientRequestSchema = z.object({
  issuer: z.string().min(1).url(),
  clientId: z.string().min(1),
  proofToken: z.string().min(1),
  accessLevel: z.enum(["public", "internal", "restricted", "confidential"]),
});
export type RegisterOAuthClientRequest = z.infer<typeof registerOAuthClientRequestSchema>;

export interface RegisterOAuthClientResponse {
  oauthClient: OAuthClientDto;
  /** Same field/meaning as `ListOAuthClientsResponse.oauthResolutionEnabled`
   * (code-review finding): that flag only ever reached a caller who re-fetched
   * the list afterward. A caller driving this route directly (not through the
   * admin UI, which always lists after registering) got no signal at all that
   * the client it just registered can never authenticate while
   * `IDENTITY_OAUTH_ENABLED` is off — surfaced here too so registration's own
   * response is self-contained, still without gating registration itself
   * (this file's own `OAuthClientRouteContext` doc comment). */
  oauthResolutionEnabled: boolean;
}

// --- connector health (spec-connector-health.md Decision 1/2/5/6) ----------

/** Copied from connectors/runtime's `ConnectorHealthStatus` (see this file's
 * header comment — every shape here is re-declared verbatim, never imported
 * from another module's domain). */
export type ConnectorHealthStatusDto = "healthy" | "recent_error" | "quarantined" | "never_synced";

/** Server-side classification of a stored error: `transient` clears on a retry, `persistent` needs a person. */
export type ConnectorErrorClassDto = "transient" | "persistent";

/** Mirrors connectors/runtime's `ConnectorHealthSummary` fields exactly —
 * `lastError` is already sanitized (Decision 3) by the time it reaches this
 * boundary; `tenantId` is never part of the shape (never caller-supplied,
 * redundant with the session it was resolved from — same convention as
 * every other DTO in this file). */
export interface ConnectorHealthSummaryDto {
  connectorInstance: string;
  containerKey: string;
  status: ConnectorHealthStatusDto;
  cursor: string | null;
  lastIncrementalAt: string | null;
  lastSweepAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  quarantined: boolean;
  /** ISO. When the runtime retries on its own; null when quarantined or nothing is scheduled. */
  nextAttemptAt: string | null;
  /** Documents delivered / failed by the most recent run (so far, if it is still running). */
  lastRunDocumentsDelivered: number;
  lastRunDocumentsFailed: number;
  /** null when there is no lastError. "failed": the run itself ended on an error. "completed_with_errors":
   * the run finished and only individual documents failed. `status` is NOT changed by this. */
  lastRunOutcome: "failed" | "completed_with_errors" | null;
  /** null when there is no lastError. */
  errorClass: ConnectorErrorClassDto | null;
  updatedAt: string;
}

// --- GET /api/accounts/connectors/health ------------------------------------

export interface ListConnectorHealthResponse {
  connectorHealth: ConnectorHealthSummaryDto[];
}

// --- GET /api/accounts/connectors/failing-documents (admin only) -------------

export interface FailingDocumentDto {
  /** Instance-qualified: `{connectorInstance}:{sourceId}`. */
  sourceId: string;
  title: string | null;
  lastAttemptedAt: string;
  /** Sanitized. */
  lastError: string | null;
  errorClass: ConnectorErrorClassDto | null;
}

export interface ListFailingDocumentsResponse {
  documents: FailingDocumentDto[];
  /** All currently failing documents of the container, not just those returned. */
  total: number;
}

// --- GET /api/accounts/activity (docs/specs/spec-activity.md) ---------------
// A null block means that source failed; [] / zero counts mean nothing happening.

export interface ActivitySyncDto {
  connectorInstance: string;
  containerKey: string;
  source: string;
  mode: "incremental" | "full";
  cadence: "fetch" | "sweep";
  /** ISO UTC. */
  startedAt: string;
  pagesDeliveredThisRun: number;
  documentsDelivered: number;
  documentsFailed: number;
  /** ISO UTC. Last sign of life (start, then each page/document). */
  lastProgressAt: string;
}

export interface ActivityQueriesDto {
  /** The previous full minute. */
  lastMinute: number;
  lastHour: number;
  errorsLastHour: number;
  p50Ms: number | null;
  /** null when lastHour === 0. */
  p95Ms: number | null;
}

export interface ActivityIndexingDto {
  chunksLastHour: number;
  chunksLast24h: number;
}

export interface ActivityLlmDto {
  callsLastHour: number;
  /** input + output. */
  totalTokensLastHour: number;
  /** USD; null if any row is unpriced; 0 if no rows. */
  costLastHour: number | null;
}

export interface GetActivityResponse {
  generatedAt: string;
  syncsInFlight: ActivitySyncDto[] | null;
  queries: ActivityQueriesDto | null;
  indexing: ActivityIndexingDto | null;
  llm: ActivityLlmDto | null;
}

// --- webhook connector health (spec-connector-health.md Decision 1/2/5/6,
// plan-deliver-connector-health.md WP3) --------------------------------------

/** Mirrors connectors/webhook's `WebhookContainerHealthSummary` fields
 * exactly — `lastError` is already sanitized (Decision 3) by the time it
 * reaches this boundary; `tenantId` is never part of the shape (same
 * convention as every other DTO in this file). Unlike
 * `ConnectorHealthSummaryDto`, carries `containerId`/`name` — webhook
 * containers have no equivalent to `SyncState`'s own (connectorInstance,
 * containerKey) composite identity, so this is what tells rows in the admin
 * table's "Webhook connectors" section apart. */
export interface WebhookContainerHealthSummaryDto {
  containerId: string;
  name: string;
  lastReceivedAt: string | null;
  lastDeliveredAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  parkedCount: number;
}

// --- GET /api/accounts/connectors/webhook-health ----------------------------

export interface ListWebhookHealthResponse {
  webhookHealth: WebhookContainerHealthSummaryDto[];
}

// --- confluence page report (docs/specs/spec-manage-confluence-index.md
// Decision 3; docs/plans/plan-manage-confluence-index.md WP3) ---------------

/** Mirrors `GetConfluencePageReport`'s `ConfluencePageReportRow` fields
 * exactly — `lastError` is already sanitized (same read-boundary rule as
 * `ConnectorHealthSummaryDto.lastError`) by the time it reaches this
 * boundary; `tenantId` is never part of the shape (same convention as every
 * other DTO in this file). */
export interface ConfluencePageReportRowDto {
  sourceId: string;
  containerKey: string;
  spaceKey: string | null;
  title: string | null;
  sourceUrl: string | null;
  lastAttemptedAt: string;
  lastSuccessAt: string | null;
  lastError: string | null;
}

// --- GET /api/accounts/confluence-pages -------------------------------------

export interface ListConfluencePagesResponse {
  pages: ConfluencePageReportRowDto[];
  nextCursor: string | null;
}

// --- POST /api/accounts/connectors/{instance}/{container}/retry (spec-
// connector-health.md Decision 3; plan-deliver-connector-health.md WP5) ----

/** The enqueue-and-acknowledge shape Decision 3 fixes — `RetryConnectorSync`
 * never waits for the actual sync outcome, so this is the only status this
 * response ever carries (never "succeeded"/"failed" — those describe the
 * enqueue call itself, mapped to the HTTP status code, not this body). */
export interface RetryConnectorSyncResponse {
  status: "requested";
}

// --- POST /api/accounts/connectors/{instance}/{container}/clear-quarantine
// (spec-connector-health.md Decision 3) — no request/response body; 204 on
// success, mirroring handleDisableWebhookContainer's own shape (webhook-
// handlers.ts) — a single idempotent write with nothing new to report back
// beyond the status code itself.

// --- POST /api/accounts/webhook-containers/{id}/redeliver (spec-connector-
// health.md Decision 3; plan-deliver-connector-health.md WP6) -------------

/** The SAME enqueue-and-acknowledge shape as `RetryConnectorSyncResponse`
 * above — `RedeliverParkedEvents` never waits for the actual redelivery
 * outcome either, so this is the only status this response ever carries. */
export interface RedeliverParkedEventsResponse {
  status: "requested";
}

// --- LLM usage & cost dashboard (docs/specs/spec-llm-usage-dashboard.md
// Decisions 1/2/3) — every shape below is re-declared verbatim from
// llm-usage/'s own domain types (see this file's own header comment), never
// imported from @knowhow/llm-usage. ---------------------------------------

/** Copied from `packages/llm-usage/src/domain/call-site.ts`'s `CallSite` —
 * see that file's own header comment for why this is a closed union of
 * exactly eleven literals. */
export type CallSiteDto =
  | "layer1_prefix_fusion"
  | "layer2_propositions"
  | "layer3_raptor_summary"
  | "layer4_entity_extraction"
  | "layer4_community_summary"
  | "layer5_hyde"
  | "wiki_page_synthesis"
  | "reconciliation_conflict_judgment"
  | "search_answer_synthesis"
  | "conventions_naming"
  | "conventions_discovery"
  | "observations_grouping"
  | "observations_belief"
  | "memory_reflect";

export type LlmUsageGroupByDto = "provider" | "model" | "call_site" | "day";
export type LlmUsageStatusDto = "success" | "error";
export type LlmUsageErrorTypeDto = "timeout" | "rate_limited" | "malformed_json" | "provider_error";

// --- GET /api/accounts/llm-usage/summary --------------------------------

/** Mirrors llm-usage/'s `UsageSummaryRow` fields exactly. */
export interface UsageSummaryRowDto {
  groupKey: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  callCount: number;
  errorCount: number;
}

export interface GetLlmUsageSummaryResponse {
  summary: UsageSummaryRowDto[];
}

// --- GET /api/accounts/llm-usage/total-cost -------------------------------

/** Mirrors llm-usage/'s `TotalCostResult` fields exactly. */
export interface GetLlmTotalCostResponse {
  totalCostUsd: number | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  callCount: number;
}

// --- GET /api/accounts/llm-usage/entries ----------------------------------

/** Mirrors llm-usage/'s `UsageLogEntry` fields exactly. `tenantId` is never
 * part of the shape (same convention as every other DTO in this file). */
export interface UsageLogEntryDto {
  id: string;
  provider: string;
  model: string;
  host: string;
  callSite: CallSiteDto;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number | null;
  costUsd: number | null;
  latencyMs: number;
  status: LlmUsageStatusDto;
  errorType: LlmUsageErrorTypeDto | null;
  createdAt: string;
}

export interface ListLlmUsageEntriesResponse {
  entries: UsageLogEntryDto[];
  nextCursor: string | null;
}

// --- GET /api/accounts/llm-usage/entries/export.csv -----------------------
// No JSON response body — `Content-Type: text/csv`,
// `Content-Disposition: attachment; filename="llm-usage-<from>-<to>.csv"`
// (Decision 3). See llm-usage-handlers.ts's own header comment for the
// streaming shape (Assumption A4).

// --- /api/accounts/invite-link (plan-first-run.md Phase 3) ---------------------

export const createInviteLinkRequestSchema = z.object({
  allowedEmailDomain: z.string().optional(),
});
export type CreateInviteLinkRequest = z.infer<typeof createInviteLinkRequestSchema>;

/** The token is in this response only: it is shown once and never readable again (Q12). */
export interface CreateInviteLinkResponse {
  token: string;
  allowedEmailDomain: string;
  expiresAt: string;
}

/** `GET`: never the token. */
export interface InviteLinkStatusResponse {
  link: { allowedEmailDomain: string | null; expiresAt: string; expired: boolean } | null;
}

// --- POST /api/accounts/join/preview, POST /api/accounts/join ------------------

export const joinPreviewRequestSchema = z.object({
  token: z.string().min(1),
});

// --- SSO (login discovery + admin config; the plugin owns everything behind the ports) ---

/** `GET /api/accounts/login-method?email=`. The browser binding secret travels in a cookie only, never here. */
export type LoginMethodResponse = { method: "password" } | { method: "sso"; startUrl: string; passwordAllowed: boolean };

/** Query param the callback adds to `/admin/login` on failure; a fixed enum the SPA maps to copy. */
export const SSO_ERROR_QUERY_PARAM = "ssoError";

export const ssoConfigRequestSchema = z.object({
  issuer: z.string().min(1),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  allowedEmailDomain: z.string().min(1),
  /** Name of the ID-token claim carrying directory groups; no whitespace, so a pasted "groups " is refused rather than silently never matching. */
  groupsClaim: z.string().regex(GROUPS_CLAIM_PATTERN).optional(),
});

/** `PUT` may omit the secret only if the plugin supports keeping it; the port requires it, so v1 requires it. */
export const updateSsoConfigRequestSchema = ssoConfigRequestSchema.extend({ ssoEnforced: z.boolean().optional() });

/** Mirrors the port's `SsoOidcConfig` (no secret), minus `tenantId`. */
export interface SsoConfigDto {
  id: string;
  issuer: string;
  clientId: string;
  allowedEmailDomain: string;
  groupsClaim?: string;
  ssoEnforced: boolean;
  status: "active" | "disabled";
  hasBeenUsedSuccessfully: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GetSsoConfigResponse {
  config: SsoConfigDto | null;
  /** False when no SSO plugin is loaded. */
  available: boolean;
  /** The callback URL to register at the identity provider; absent when the server has none. */
  redirectUri?: string;
}

export interface SsoConfigResponse {
  config: SsoConfigDto;
}

export type JoinPreviewResponse = { method: "sso" } | { method: "password"; domain: string };

export const joinRequestSchema = z.object({
  token: z.string().min(1),
  email: z.string().trim().min(1),
  password: z.string().min(1),
});
export type JoinRequest = z.infer<typeof joinRequestSchema>;

export interface JoinResponse {
  userId: string;
  tenantId: string;
  role: "member";
}

/** 202 from POST /join: the account was created but no session was minted (SSO appeared after the join committed). The user must sign in; login still enforces SSO. */
export interface JoinSignInRequiredResponse {
  outcome: "joined_sign_in_required";
}

// --- shared error shape ----------------------------------------------------------

export interface ErrorResponse {
  error: string;
  field?: string;
}

// --- webhook containers (spec-webhook-connector.md "Container config") ------

/** Copied from `packages/connectors/webhook/src/domain/webhook-container.ts`'s
 * `WebhookContainerFormat`/`WebhookTrustTier`/`WebhookSensitivity` (see this
 * file's header comment — every shape here is re-declared verbatim, never
 * imported from another module's domain). */
export type WebhookContainerFormatDto = "markdown" | "plaintext" | "html";
export type WebhookTrustTierDto = 1 | 2 | 3;
export type WebhookSensitivityDto = "public" | "internal" | "restricted" | "confidential";

/** Copied from `packages/connectors/webhook/src/domain/field-mapping.ts`'s
 * `FieldMapping` — `sourceId`/`content` required, the rest optional dot-paths. */
export interface WebhookFieldMappingDto {
  sourceId: string;
  content: string;
  title?: string;
  sourceUrl?: string;
  assertedAt?: string;
  eventTypePath?: string;
}

/** Mirrors `WebhookContainer`'s fields exactly, `tenantId` omitted (never
 * caller-supplied, redundant with the session it was resolved from — same
 * convention as `MemberDto`/`ApiKeyDto`). */
export interface WebhookContainerDto {
  id: string;
  name: string;
  fieldMapping: WebhookFieldMappingDto;
  format: WebhookContainerFormatDto;
  scopes: string[];
  trustTier: WebhookTrustTierDto;
  sensitivity: WebhookSensitivityDto;
  status: "active" | "disabled";
  createdAt: string;
  updatedAt: string;
  /** spec-webhook-connector.md "Deletion correctness" — the explicit-
   * delete-only limitation, surfaced at container-creation time per that
   * section's normative "(a) at container creation" requirement. Present on
   * every response carrying a `WebhookContainerDto`, not just creation, so a
   * caller re-reading a container is reminded too. */
  deletionLimitation: string;
  /** plan-webhook-completion.md Phase 2 — HMAC signature verification.
   * NEVER the secret itself, in any form (plaintext or ciphertext) — only
   * whether one is configured. `CreateWebhookContainer`/
   * `UpdateWebhookContainer` (the only two endpoints that ever return this
   * DTO) compute this from `container.signingSecretCiphertext !== null`. */
  hasSigningSecret: boolean;
  /** plan-webhook-completion.md Phase 4 — manifest reconciliation opt-in
   * (`true` requires `hasSigningSecret: true` on the resulting row — enforced
   * server-side at write time, not by this DTO). */
  fullSyncEnabled: boolean;
  /** The manifest-reconciliation quarter of the health surface, mirrored
   * directly from the `WebhookContainer` entity (these three columns live on
   * `webhook_container` itself, unlike `reconciliationQuarantinedCount` below
   * — see `WebhookContainerHealthDto`'s own doc comment for that field's
   * different, composed-at-read-time source). `null` until the first
   * reconciliation for this container completes. */
  lastReconciliationAt: string | null;
  lastReconciliationDeletedCount: number | null;
  lastReconciliationError: string | null;
}

const webhookFieldMappingSchema = z.object({
  sourceId: z.string().min(1),
  content: z.string().min(1),
  title: z.string().min(1).optional(),
  sourceUrl: z.string().min(1).optional(),
  assertedAt: z.string().min(1).optional(),
  eventTypePath: z.string().min(1).optional(),
});

/** `trustTier`/`sensitivity` are OPTIONAL here — unlike `WebhookContainerDto`
 * (always present on a stored container) and unlike
 * `connectors/webhook/domain`'s `CreateWebhookContainerInput` (both required,
 * no fallback). Defaulting an omitted field to the spec's documented default
 * (trust tier 3 / sensitivity 'internal' — "Container config": "Trust
 * default: 3 (informal)... Sensitivity defaults to internal") is THIS
 * boundary's job (webhook-handlers.ts), the one place in the whole delivery
 * that ever sees a caller who might omit them. */
/** plan-webhook-completion.md Phase 2 — HMAC signing fields, shared shape
 *  between create and update. `signingSecret`'s minimum length imports
 *  `connectors/webhook`'s own `MIN_SIGNING_SECRET_LENGTH` write-time check
 *  rather than restating the literal (defense-in-depth at this boundary too,
 *  not a replacement for it — the real enforcement lives in
 *  `validateWebhookContainerFields`; importing the constant is what keeps
 *  the two checks from silently drifting apart if it's ever changed).
 *  Write-only: never echoed back on any response (`WebhookContainerDto` only
 *  ever carries `hasSigningSecret: boolean`). */
const webhookSigningFieldsSchema = {
  signingSecret: z.string().min(MIN_SIGNING_SECRET_LENGTH).optional(),
  signingHeaderName: z.string().min(1).optional(),
  signingToleranceSeconds: z.number().int().positive().optional(),
};

/** plan-webhook-completion.md Phase 4 — omitted means `false` on BOTH create
 *  and update (unlike `trustTier`/`sensitivity`'s "must be explicit on
 *  update" rule): a forgotten `fullSyncEnabled` fails CLOSED, never silently
 *  granting mass-deletion capability, so defaulting it is the safe direction
 *  — see `UpdateWebhookContainerInput.fullSyncEnabled`'s own doc comment in
 *  `@knowhow/connectors-webhook` for the full reasoning. */
const fullSyncEnabledFieldSchema = { fullSyncEnabled: z.boolean().optional() };

export const createWebhookContainerRequestSchema = z.object({
  name: z.string().min(1),
  fieldMapping: webhookFieldMappingSchema,
  format: z.enum(["markdown", "plaintext", "html"]),
  scopes: z.array(z.string()),
  trustTier: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  sensitivity: z.enum(["public", "internal", "restricted", "confidential"]).optional(),
  ...webhookSigningFieldsSchema,
  ...fullSyncEnabledFieldSchema,
});
export type CreateWebhookContainerRequest = z.infer<typeof createWebhookContainerRequestSchema>;

/** `WebhookContainerAdmin.update` takes a FULL replacement, never a partial
 * patch (`UpdateWebhookContainerInput`'s own doc comment: "accounts/app's
 * later wrapper is responsible for reading the current container first if
 * it wants PATCH-style semantics ... this port itself takes the complete
 * resulting state"; `update-webhook-container.ts`'s own header comment:
 * "this wrapper passes the caller's input straight through without merging
 * against the current row"). Unlike create, `trustTier`/`sensitivity` are
 * therefore REQUIRED here, not defaulted — a PUT that omits them is a
 * malformed full-replacement request (400 invalid_argument), never a
 * silent reset of an existing container's trust tier or sensitivity down to
 * the create-time default. (An earlier version of this schema reused
 * `createWebhookContainerRequestSchema` verbatim, which silently downgraded
 * a container's sensitivity/trustTier to the CREATE defaults whenever an
 * update omitted them — a real data-classification bug, not a style
 * choice.)
 *
 * `signingSecret` here is a DELIBERATE, narrower exception (plan-webhook-
 * completion.md Phase 2, revised by Phase 4): an omitted `signingSecret`
 * means "leave the existing signing configuration unchanged" —
 * `UpdateWebhookContainer` (`@knowhow/connectors-webhook`) reads the current
 * row via `WebhookContainerStore.findById` to resolve this before writing.
 * `clearSigningSecret: true` (Phase 4) is the only explicit way to null an
 * existing secret now that omission means "keep it". */
export const updateWebhookContainerRequestSchema = z.object({
  name: z.string().min(1),
  fieldMapping: webhookFieldMappingSchema,
  format: z.enum(["markdown", "plaintext", "html"]),
  scopes: z.array(z.string()),
  trustTier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  sensitivity: z.enum(["public", "internal", "restricted", "confidential"]),
  ...webhookSigningFieldsSchema,
  clearSigningSecret: z.boolean().optional(),
  ...fullSyncEnabledFieldSchema,
});
export type UpdateWebhookContainerRequest = z.infer<typeof updateWebhookContainerRequestSchema>;

export interface WebhookContainerResponse {
  webhookContainer: WebhookContainerDto;
}

/** Copied from `packages/connectors/webhook/src/domain/webhook-container-health.ts`'s
 * `WebhookContainerHealth` verbatim (spec "Durable inbox" — the health
 * surface's four original fields, plus `reconciliationQuarantinedCount`
 * (plan-webhook-completion.md Phase 3) — composed from
 * `connectors/runtime`'s `ManifestReconciliationStore.countQuarantined`, the
 * SAME source `webhook-handlers.ts`'s `handleGetWebhookContainerHealth`
 * already passes straight through at runtime; this type was simply missing
 * the field until now (plan-webhook-completion.md Phase 4 closes the gap —
 * the wire shape was already correct, only its documented type lagged). */
export interface WebhookContainerHealthDto {
  lastReceivedAt: string | null;
  lastDeliveredAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  parkedCount: number;
  reconciliationQuarantinedCount: number;
}

export interface WebhookContainerHealthResponse {
  webhookContainerHealth: WebhookContainerHealthDto;
}

// --- webhook tokens (spec-webhook-connector.md "Auth"/"Token rotation") -----

/** NO `tenantId`, NO `keyHash`/raw token — same redaction discipline as
 * `ApiKeyDto`. */
export interface WebhookTokenDto {
  id: string;
  containerId: string;
  status: "active" | "revoked";
  createdAt: string;
  lastUsedAt: string | null;
}

export interface ListWebhookTokensResponse {
  webhookTokens: WebhookTokenDto[];
}

export const issueWebhookTokenRequestSchema = z.object({
  containerId: z.string().min(1),
});
export type IssueWebhookTokenRequest = z.infer<typeof issueWebhookTokenRequestSchema>;

/** `token` is the raw, shown-once credential — present ONLY in this one
 * response shape, never in `WebhookTokenDto` (same "never re-served" rule
 * `IssueApiKeyResponse`'s own comment documents). */
export interface IssueWebhookTokenResponse {
  id: string;
  token: string;
  containerId: string;
}

// --- agent keys (spec-agent-notes.md D13/D14; plan-agent-notes.md Phase 2) ---

/** NO `tenantId`, NO `keyHash`/raw token, same redaction discipline as `ApiKeyDto`. */
export interface AgentKeyDto {
  id: string;
  userId: string;
  displayName: string;
  status: "active" | "revoked";
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  /** `memory_write` capability; false = read-only (D5). */
  memoryWrite: boolean;
}

export interface ListAgentKeysResponse {
  agentKeys: AgentKeyDto[];
}

/** `displayName` optional: defaults to the member's name; the use case validates it (D14). */
export const issueAgentKeyRequestSchema = z.object({
  displayName: z.string().max(400).optional(),
  memoryWrite: z.boolean().default(false),
});
export type IssueAgentKeyRequest = z.infer<typeof issueAgentKeyRequestSchema>;

/** `token` (`knk_...`) is shown once, present ONLY in this response shape. */
export interface IssueAgentKeyResponse {
  id: string;
  token: string;
  displayName: string;
  expiresAt: string;
  memoryWrite: boolean;
}

/**
 * `DELETE /api/accounts/agent-notes/{authorUuid}/{key}` (spec-shared-memory.md D6): admin delete-by-ref, 204, no body either way.
 * The key grammar mirrors agent-notes' (a `/` is allowed inside a key); anything else answers 400.
 */
export const agentNoteRefParamsSchema = z.object({
  authorUuid: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  key: z.string().regex(/^[a-z0-9][a-z0-9._/-]{0,199}$/),
});

// --- conflicts (spec-reconciliation.md decision 7, "Admin visibility") -----

/** Copied from `packages/indexing/src/domain/dtos.ts`'s `ConflictDisposition`/
 * `ConflictStatus` (see this file's header comment — every shape here is
 * re-declared verbatim, never imported from another module's domain). */
export type ConflictDispositionDto = "supersede" | "split_scope" | "unresolved";
export type ConflictStatusDto = "active" | "dismissed" | "reverted";

/** Mirrors `ConflictSummary.factA`/`.factB`'s shape exactly — a plain
 * `{type, id}` ref plus a truncated excerpt (architecture rule 10: only
 * plain data crosses a port, so `ConflictAdmin.listConflicts` already
 * returns this exact shape; re-declared here rather than imported per this
 * file's own convention). */
export interface ConflictFactRefDto {
  ref: { type: string; id: string };
  excerpt: string;
}

/** Mirrors `@knowhow/indexing`'s `ConflictSummary` fields exactly —
 * `tenantId` is never part of the port's own `ConflictSummary` either (it is
 * the `listConflicts` request's scoping key, not a field of the resulting
 * row). */
export interface ConflictSummaryDto {
  id: string;
  factA: ConflictFactRefDto;
  factB: ConflictFactRefDto;
  disposition: ConflictDispositionDto;
  reasoning: string;
  detectedAt: string;
  status: ConflictStatusDto;
  resolvedAt: string | null;
}

// --- GET /api/accounts/conflicts --------------------------------------------

export interface ListConflictsResponse {
  conflicts: ConflictSummaryDto[];
  nextCursor?: string;
}

// --- POST /api/accounts/conflicts/{id}/dismiss ------------------------------

export const dismissConflictRequestSchema = z.object({
  note: z.string().min(1),
});
export type DismissConflictRequest = z.infer<typeof dismissConflictRequestSchema>;

// --- POST /api/accounts/conflicts/{id}/revert -------------------------------

export const revertResolutionRequestSchema = z.object({
  note: z.string().min(1),
});
export type RevertResolutionRequest = z.infer<typeof revertResolutionRequestSchema>;

// --- wiki Confluence export config (docs/plans/plan-complete-wiki.md Phase 4) ---

/** Copied from `@knowhow/wiki`'s `ConfluenceExportConfig` fields, `tenantId`
 * omitted (never caller-supplied, redundant with the session it was
 * resolved from — same convention as `WebhookContainerDto`). NEVER carries
 * `apiTokenCiphertext` in any form — only `hasApiToken: boolean`, computed
 * by `toConfluenceExportConfigDto` from `apiTokenCiphertext.length > 0`
 * (always `true` in practice, since the column is NOT NULL — see
 * `@knowhow/wiki`'s own `ConfluenceExportConfig.apiTokenCiphertext` doc
 * comment; the field is still boolean-shaped, not omitted, to mirror
 * `WebhookContainerDto.hasSigningSecret`'s exact convention rather than
 * inventing a narrower one for this single case). */
export interface ConfluenceExportConfigDto {
  baseUrl: string;
  spaceKey: string;
  rootPageId: string;
  status: "active" | "disabled";
  hasApiToken: boolean;
  lastExportAt: string | null;
  lastExportError: string | null;
  createdAt: string;
  updatedAt: string;
  /** The composition root's actual `WIKI_CONFLUENCE_EXPORT_INTERVAL_MS`
   * (`apps/server/src/config/wiki.config.ts`'s `confluenceExport.intervalMs`)
   * — NOT a per-tenant/per-config field (there is exactly one scheduler
   * cadence per process). Threaded through so `packages/admin`'s staleness
   * badge (`wiki-export-health-rules.ts`'s `confluenceExportNeedsAttention`)
   * can compare `lastExportAt`'s age against the real configured interval
   * instead of guessing at a hardcoded default that silently diverges from
   * an operator's env-var override. */
  exportIntervalMs: number;
}

export interface WikiConfluenceExportConfigResponse {
  confluenceExportConfig: ConfluenceExportConfigDto;
}

// --- POST /api/accounts/wiki/confluence-export-config -----------------------

export const createWikiConfluenceExportConfigRequestSchema = z.object({
  baseUrl: z.string().min(1),
  spaceKey: z.string().min(1),
  rootPageId: z.string().min(1),
  // Required on create (`@knowhow/wiki`'s own `CreateConfluenceExportConfigInput
  // .apiToken` doc comment — the NOT NULL `api_token_ciphertext` column has
  // no "unconfigured" state), unlike webhook's optional `signingSecret`.
  apiToken: z.string().min(MIN_API_TOKEN_LENGTH),
});
export type CreateWikiConfluenceExportConfigRequest = z.infer<typeof createWikiConfluenceExportConfigRequestSchema>;

// --- PUT /api/accounts/wiki/confluence-export-config -------------------------

/** `ConfluenceExportConfigAdmin.update` full-replaces `baseUrl`/`spaceKey`/
 * `rootPageId` (all required here, same "PUT omits nothing" discipline
 * `updateWebhookContainerRequestSchema`'s own doc comment documents) but
 * treats `apiToken` as the SAME omitted-means-unchanged / `clearApiToken`-
 * means-clear-and-disable / explicit-value-means-rotate three-way convention
 * `UpdateConfluenceExportConfigInput`'s own doc comment (`@knowhow/wiki`)
 * fixes — mirrors `updateWebhookContainerRequestSchema`'s identical
 * treatment of `signingSecret`/`clearSigningSecret`. */
export const updateWikiConfluenceExportConfigRequestSchema = z.object({
  baseUrl: z.string().min(1),
  spaceKey: z.string().min(1),
  rootPageId: z.string().min(1),
  apiToken: z.string().min(MIN_API_TOKEN_LENGTH).optional(),
  clearApiToken: z.boolean().optional(),
});
export type UpdateWikiConfluenceExportConfigRequest = z.infer<typeof updateWikiConfluenceExportConfigRequestSchema>;

// --- enrichment layer config (docs/plans/plan-improve-code-indexing.md Phase 3) ---

/** `source` bounds — feeds `enrichment_layer_config`'s `(tenant_id, source)`
 * unique index and a `GET` query parameter. Unlike a free-form value, it gets
 * an explicit `.min(1).max(64)` bound (every comparable field in this file is
 * already length- or enum-bounded); kept a plain bounded string rather than a
 * hard `z.enum(...)` since indexing treats `source` as opaque (same as
 * `documents.source` itself, which has no CHECK). */
export const enrichmentLayerConfigSourceSchema = z.string().min(1).max(64);

/** Same shape as indexing/'s `EnrichmentLayerConfigView` (@knowhow/indexing)
 * — `layer2IsDefault`/`layer4IsDefault` tell the admin UI whether the shown
 * value is a stored per-tenant override or the source-type default it fell
 * back to. */
export interface EnrichmentLayerConfigDto {
  source: string;
  layer2Enabled: boolean;
  layer4Enabled: boolean;
  layer2IsDefault: boolean;
  layer4IsDefault: boolean;
}

export interface EnrichmentLayerConfigResponse {
  enrichmentLayerConfig: EnrichmentLayerConfigDto;
}

// --- GET /api/accounts/enrichment-config ------------------------------------

export const getEnrichmentLayerConfigRequestSchema = z.object({
  source: enrichmentLayerConfigSourceSchema,
});
export type GetEnrichmentLayerConfigRequest = z.infer<typeof getEnrichmentLayerConfigRequestSchema>;

// --- PUT /api/accounts/enrichment-config ------------------------------------

/** At least one of `layer2Enabled`/`layer4Enabled` must be present — an
 * empty `{}` body is a `400`, not a silent no-op write (docs/plans/
 * plan-improve-code-indexing.md Phase 3). */
export const updateEnrichmentLayerConfigRequestSchema = z
  .object({
    source: enrichmentLayerConfigSourceSchema,
    layer2Enabled: z.boolean().optional(),
    layer4Enabled: z.boolean().optional(),
  })
  .refine((body) => body.layer2Enabled !== undefined || body.layer4Enabled !== undefined, {
    message: "at least one of layer2Enabled/layer4Enabled must be provided",
  });
export type UpdateEnrichmentLayerConfigRequest = z.infer<typeof updateEnrichmentLayerConfigRequestSchema>;

// --- memory costing (docs/plans/plan-agent-memory.md Phase 4) ---
// Field shapes mirror indexing/'s MemoryCostingView; value bounds are enforced once, by indexing/'s validator behind
// UpdateMemoryCosting (a 400 `validation_failed` with the field), so this schema only checks types and rejects unknown keys.

export interface MemoryCostingDto {
  observationsEnabled: boolean;
  captureAllowed: boolean;
  spendLimitMicroUsd: number | null;
  period: "daily" | "monthly";
  perRunTokenCap: number | null;
  modelTier: "general" | "indexing";
  groupingModelTier: "general" | "indexing" | null;
  beliefModelTier: "general" | "indexing" | null;
  clusterSizeCap: number;
  minIntervalMinutes: number;
  defaultTtlDays: number | null;
  llmConcurrency: number;
  alertPct: number | null;
  reflectEnabled: boolean;
  reflectSpendLimitMicroUsd: number | null;
  reflectMemberRatePerMin: number;
  isDefault: boolean;
  lastRunAt: string | null;
  lastStopReason: string | null;
  lastRunNotesProcessed: number | null;
}

export interface MemoryCostingResponse {
  memoryCosting: MemoryCostingDto;
}

const modelTierSchema = z.enum(["general", "indexing"]);

/** PUT body: partial; `null` clears a nullable field. No tenant id (it comes from the session) and unknown keys are a 400. */
export const updateMemoryCostingRequestSchema = z
  .object({
    observationsEnabled: z.boolean(),
    captureAllowed: z.boolean(),
    spendLimitMicroUsd: z.number().nullable(),
    period: z.enum(["daily", "monthly"]),
    perRunTokenCap: z.number().nullable(),
    modelTier: modelTierSchema,
    groupingModelTier: modelTierSchema.nullable(),
    beliefModelTier: modelTierSchema.nullable(),
    clusterSizeCap: z.number(),
    minIntervalMinutes: z.number(),
    defaultTtlDays: z.number().nullable(),
    llmConcurrency: z.number(),
    alertPct: z.number().nullable(),
    reflectEnabled: z.boolean(),
    reflectSpendLimitMicroUsd: z.number().nullable(),
    reflectMemberRatePerMin: z.number(),
  })
  .partial()
  .strict();
export type UpdateMemoryCostingRequest = z.infer<typeof updateMemoryCostingRequestSchema>;

export interface MemoryCostingSpendResponse {
  spend: {
    period: "daily" | "monthly";
    periodStart: string;
    spendUsd: number;
    unpriced: boolean;
    inputTokens: number;
    outputTokens: number;
    callCount: number;
    lastRunAt: string | null;
    lastStopReason: string | null;
    lastRunNotesProcessed: number | null;
    /** `memory_reflect` ledger rows of the same period (reflect's own spend, separate from observations). */
    reflect: { spendUsd: number; unpriced: boolean; inputTokens: number; outputTokens: number; callCount: number };
  };
}

// --- indexing policy (docs/plans/plan-container-indexing-policy.md Phase 4) ---

/** Wire bounds only; source membership/trim/cap rules live in accounts/app (indexing-policy.ts). */
const indexingPolicySourceSchema = z.string().min(1).max(64);
const indexingPolicyContainerKeySchema = z.string().trim().min(1).max(MAX_CONTAINER_KEY_LENGTH);
const indexingPolicyFlagSchema = z.boolean().nullable().optional();

export interface IndexingPolicyDto {
  source: string;
  containerKey: string;
  /** `null` = inherit. */
  llmEnrichment: boolean | null;
  layer2Enabled: boolean | null;
  layer4Enabled: boolean | null;
  updatedAt: string;
  /** Documents stamped with this exact (source, containerKey); 0 on a populated source = likely typo (A10). */
  matchedDocumentCount: number;
}

export interface StampedContainerDto {
  source: string;
  containerKey: string;
  documentCount: number;
}

/** GET /api/accounts/indexing-policies */
export interface IndexingPoliciesResponse {
  policies: IndexingPolicyDto[];
  /** Capped list of distinct stamped containers (suggestions); `documentCount` is a lower bound. */
  stampedContainers: StampedContainerDto[];
  /** True when more stamped containers exist than `stampedContainers` lists. Optional for older servers. */
  stampedContainersTruncated?: boolean;
  /** Per source: documents indexed before container stamping existed (A4). */
  unstampedDocumentCounts: Record<string, number>;
}

/**
 * PUT /api/accounts/indexing-policies — MERGES into the row (review pass 3 #1): an omitted field
 * keeps its stored value, `null` clears it to inherit, a boolean sets it. A merge that leaves all
 * three NULL deletes the row (response `policy: null`).
 */
export const setIndexingPolicyRequestSchema = z
  .object({
    source: indexingPolicySourceSchema,
    containerKey: indexingPolicyContainerKeySchema,
    llmEnrichment: indexingPolicyFlagSchema,
    layer2Enabled: indexingPolicyFlagSchema,
    layer4Enabled: indexingPolicyFlagSchema,
  })
  .refine((b) => b.llmEnrichment !== undefined || b.layer2Enabled !== undefined || b.layer4Enabled !== undefined, {
    message: "at least one of llmEnrichment/layer2Enabled/layer4Enabled must be provided",
  });
export type SetIndexingPolicyRequest = z.infer<typeof setIndexingPolicyRequestSchema>;

export interface SetIndexingPolicyResponse {
  /** `null` when the merge left no override, so no row is stored. */
  policy: IndexingPolicyDto | null;
  /**
   * True when re-stamping existing documents did not finish within the request's wall-clock budget
   * (or a batch failed). Stamping runs synchronously inside the request, not in the background;
   * re-saving the same policy resumes it. New ingests are already protected by their own write guards.
   */
  stampsPending: boolean;
}

/** DELETE /api/accounts/indexing-policies?source=&containerKey= */
export const deleteIndexingPolicyRequestSchema = z.object({
  source: indexingPolicySourceSchema,
  containerKey: indexingPolicyContainerKeySchema,
});

export interface DeleteIndexingPolicyResponse {
  /** Same meaning as `SetIndexingPolicyResponse.stampsPending`; removing the policy again resumes it. */
  stampsPending: boolean;
}

/** GET/PUT /api/accounts/indexing-default */
export const setIndexingDefaultRequestSchema = z.object({ llmEnrichmentDefault: z.boolean() });
export interface IndexingDefaultResponse {
  llmEnrichmentDefault: boolean;
  /** True when re-stamping existing documents did not finish within the request's budget (re-saving resumes it). */
  stampsPending?: boolean;
}

// --- projects (docs/plans/plan-project-onboarding.md Phase 5) ---------------------------------

const projectPolicySchema = z.object({
  // D9: an explicit choice, never defaulted at the edge.
  llmEnrichment: z.boolean(),
  layer2Enabled: z.boolean().optional(),
  layer4Enabled: z.boolean().optional(),
});

/** `config` is source-type specific and validated by projects/'s descriptor; here only its outer shape and size. */
const projectSourceConfigSchema = z
  .record(z.string(), z.unknown())
  // Size cap (Phase 8): a pasted credential or URL is a short string; nothing legitimate is large.
  .refine((c) => Object.keys(c).length <= 30 && Object.values(c).every((v) => typeof v !== "string" || v.length <= 2000), { message: "config value too large" });
const projectSourceFieldsSchema = {
  scopes: z.array(z.string().max(100)).max(20),
  trustTier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  sensitivity: z.enum(["public", "internal", "restricted", "confidential"]),
};
export const projectSourceInputSchema = z.object({ source: z.string().min(1).max(50), config: projectSourceConfigSchema, ...projectSourceFieldsSchema });

export const createProjectRequestSchema = z.object({
  name: z.string().min(1).max(200),
  policy: projectPolicySchema,
  sources: z.array(projectSourceInputSchema).min(1).max(50),
});
export type CreateProjectRequest = z.infer<typeof createProjectRequestSchema>;

export const updateProjectRequestSchema = z
  .object({ name: z.string().min(1).max(200).optional(), policy: projectPolicySchema.optional() })
  .refine((b) => b.name !== undefined || b.policy !== undefined, { message: "name or policy is required" });
export type UpdateProjectRequest = z.infer<typeof updateProjectRequestSchema>;

export const addProjectSourceRequestSchema = projectSourceInputSchema;

export const updateProjectSourceRequestSchema = z.object({
  config: projectSourceConfigSchema.optional(),
  scopes: projectSourceFieldsSchema.scopes.optional(),
  trustTier: projectSourceFieldsSchema.trustTier.optional(),
  sensitivity: projectSourceFieldsSchema.sensitivity.optional(),
  status: z.enum(["active", "disabled"]).optional(),
});

const projectFlagSchema = z.boolean().nullable().optional();
export const setProjectSourcePolicyRequestSchema = z.object({
  llmEnrichment: projectFlagSchema,
  layer2Enabled: projectFlagSchema,
  layer4Enabled: projectFlagSchema,
});

export interface ProjectSourceDto {
  id: string;
  source: string;
  containerKey: string;
  config: Record<string, unknown>;
  scopes: string[];
  trustTier: 1 | 2 | 3;
  sensitivity: "public" | "internal" | "restricted" | "confidential";
  status: "active" | "disabled";
  /** Phase 8, admin only: a credential is saved for this source. Present only when true; the credential itself is never returned. */
  hasCredential?: true;
  /** Phase 3's runtime status; absent when the status service is not wired. */
  runtimeStatus?: string;
  /** GitHub sources: how fresh the local copy is. `stale` = the last fetch failed and the last good copy is being read. */
  mirror?: { fetchedAt?: string; stale: boolean; reason?: string };
}

export interface ProjectDto {
  id: string;
  name: string;
  status: "active" | "disabled";
  policy: { llmEnrichment: boolean; layer2Enabled?: boolean; layer4Enabled?: boolean };
  createdAt: string;
  updatedAt: string;
  sources: ProjectSourceDto[];
}

export interface ProjectResponse {
  project: ProjectDto;
}
export interface ListProjectsResponse {
  projects: ProjectDto[];
}
export interface ProjectSourceResponse {
  source: ProjectSourceDto;
}
// --- GitHub connections (plan-project-onboarding.md Phases 7B/7D). No secret appears in any of these shapes. ---

export const startGithubConnectionRequestSchema = z.object({
  accountLogin: z.string().min(1).max(39),
  accountType: z.enum(["organization", "user"]),
});
export type StartGithubConnectionRequest = z.infer<typeof startGithubConnectionRequestSchema>;

export type StartGithubConnectionResponse =
  | { step: "register"; postUrl: string; manifest: string; state: string }
  | { step: "install"; installUrl: string };

export interface GithubConnectionDto {
  id: string;
  accountLogin: string;
  accountType: "organization" | "user";
  appSlug: string;
  status: "pending" | "connected" | "revoked";
  createdAt: string;
}
export interface ListGithubConnectionsResponse {
  /** Whether the GitHub App path is on, and whether a pasted fine-grained token is accepted. */
  appEnabled: boolean;
  patEnabled: boolean;
  connections: GithubConnectionDto[];
}
export interface GithubRepositoriesResponse {
  repositories: { owner: string; name: string; defaultBranch: string; private: boolean }[];
}

export interface RepoCandidatesResponse {
  repos: { path: string; name: string; currentBranch?: string }[];
  truncated: boolean;
}
export interface PurgeProjectResponse {
  documentsDeleted: number;
  sourcesSkipped: number;
}
export interface SetProjectSourcePolicyResponse {
  stampsPending: boolean;
}

// --- Conventions sourced rules (docs/plans/plan-conventions-sourced-rules.md R20; Phase 3). Admin-only routes, absent unless CONVENTIONS_RULES_ENABLED. ---
export const conventionRuleStatusSchema = z.enum(["pending", "approved", "rejected", "suspended", "stale"]);
export const conventionRuleDecisionSchema = z.enum(["approve", "reject", "suspend", "reinstate", "reopen"]);
const conventionRuleSourceClassSchema = z.enum(["dep-cruiser", "eslint", "biome", "tsconfig", "ci", "hooks", "scripts", "agent-doc", "contributor-doc", "adr"]);

export const conventionRuleDecisionRequestSchema = z.object({
  profileId: z.string().min(1).max(500),
  decision: conventionRuleDecisionSchema,
  expectedStatus: conventionRuleStatusSchema,
});
export type ConventionRuleDecisionRequest = z.infer<typeof conventionRuleDecisionRequestSchema>;

export const conventionRuleBulkApproveRequestSchema = z.object({ profileId: z.string().min(1).max(500), sourceClass: conventionRuleSourceClassSchema });

export const listConventionRulesQuerySchema = z.object({
  profileId: z.string().min(1).max(500).optional(),
  status: conventionRuleStatusSchema.optional(),
  cursor: z.string().min(1).max(1000).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export interface ConventionRuleDto {
  ruleId: string;
  profileId: string;
  /** The RAW stored quote, exactly as harvested (all characters). The UI shows it as a text node; only the published document is defanged. */
  text: string;
  path: string;
  startLine: number;
  endLine: number;
  sourceClass: string;
  unitKind: string;
  modal: "must" | "should" | null;
  enforcement: "enforced" | "documented";
  gateLinks: { path: string; line: number }[];
  evidence: { kind: string; label: string; numerator: number; denominator: number; examples: string[] }[];
  alsoIn: { path: string; startLine: number }[];
  /** The conventions tripwire verdict (one pattern list, computed server-side): the UI WARNS on it and never hides the rule. */
  injectionLike: boolean;
  status: "pending" | "approved" | "rejected" | "suspended" | "stale";
  firstSeenAt: string;
  lastVerifiedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
}
export interface ListConventionRulesResponse {
  rules: ConventionRuleDto[];
  nextCursor: string | null;
}
export interface DecideConventionRuleResponse {
  rule: ConventionRuleDto;
  changed: boolean;
  republish: "published" | "deferred" | "none";
}
export interface BulkApproveConventionRulesResponse {
  approved: number;
}
export interface ConventionRuleConflictResponse extends ErrorResponse {
  /** Why the decision did not apply: the status the rule actually has now (the UI reloads and shows it). */
  currentStatus: "pending" | "approved" | "rejected" | "suspended" | "stale";
}

// --- /api/accounts/groups* (docs/plans/plan-memory-groups.md G1, D8) -------------
// Names are labels, never identities. Strict bodies: unknown keys (including a tenant id) are 400. Length and control-character
// rules live once, in accounts/domain's `normalizeGroupName` (a 400 `validation_failed` with the field).

export interface GroupDto {
  id: string;
  name: string;
  source: "local" | "directory";
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}
export interface ListGroupsResponse {
  groups: GroupDto[];
}
export interface GroupResponse {
  group: GroupDto;
}
export interface GroupMemberDto {
  userId: string;
  email: string;
  source: "local" | "directory";
  addedAt: string;
}
export interface ListGroupMembersResponse {
  members: GroupMemberDto[];
}
export const createGroupRequestSchema = z.object({ name: z.string() }).strict();
export type CreateGroupRequest = z.infer<typeof createGroupRequestSchema>;
export const renameGroupRequestSchema = z.object({ name: z.string() }).strict();
export type RenameGroupRequest = z.infer<typeof renameGroupRequestSchema>;
export const addGroupMemberRequestSchema = z.object({ userId: z.uuid() }).strict();
export type AddGroupMemberRequest = z.infer<typeof addGroupMemberRequestSchema>;

// --- audit (host routes under /api/accounts/audit/) --------------------------------------------------------------

export const AUDIT_EVENTS_DEFAULT_LIMIT = 200;
export const AUDIT_EVENTS_MAX_LIMIT = 1000;
/** Longest cursor the host accepts back; a `nextCursor` the plugin hands out is held to it, or the client could not follow it. */
export const AUDIT_CURSOR_MAX_LENGTH = 512;

// The date part must survive a round trip: `Date.parse` rolls 2026-02-30 over to March 2 and reads 24:00:00 as the next day.
// The plugin gets the canonical `toISOString()` form (always three fraction digits), so a plugin that compares text orders `...00Z` and `...00.500Z` correctly.
const isoUtc = z
  .string()
  .regex(ISO_UTC)
  .refine((v) => {
    const t = Date.parse(v);
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v.slice(0, 10);
  })
  .transform((v) => new Date(v).toISOString());

/** Query of `GET audit/events` and `audit/events/export.ndjson` (the export ignores `limit` and does not parse it). Unknown params are ignored; bad ones are a 400. */
export const auditEventsQuerySchema = z
  .object({
    from: isoUtc.optional(),
    to: isoUtc.optional(),
    cursor: z.string().min(1).max(AUDIT_CURSOR_MAX_LENGTH).optional(),
    limit: z.coerce.number().int().min(1).max(AUDIT_EVENTS_MAX_LIMIT).default(AUDIT_EVENTS_DEFAULT_LIMIT),
  })
  .refine((q) => q.from === undefined || q.to === undefined || Date.parse(q.from) <= Date.parse(q.to));

/** True when `v` holds a space, a C0 control character (U+0000 to U+0020) or DEL (U+007F). A char-code scan, so no control character sits in a regex literal. */
export function hasSpaceOrControl(v: string): boolean {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return true;
  }
  return false;
}

/** Full replace. The plugin applies the stricter rules (secret length in bytes, host checks). */
export const auditSiemRequestSchema = z.strictObject({
  // No whitespace or control character: `new URL` strips tabs and newlines and trims the ends, so the plugin would otherwise be handed (and may log) text the parser quietly changed.
  url: z.string().max(2048).refine((v) => !hasSpaceOrControl(v)).refine((v) => {
    try {
      return new URL(v).protocol === "https:";
    } catch {
      return false;
    }
  }),
  hmacSecret: z.string().min(16).max(256),
  bearerToken: z.string().min(1).max(512).optional(),
  enabled: z.boolean(),
});

export const AUDIT_RETENTION_MIN_DAYS = 30;
export const AUDIT_RETENTION_MAX_DAYS = 3650;
/** `null` keeps events forever. */
export const auditRetentionRequestSchema = z.strictObject({ days: z.number().int().min(AUDIT_RETENTION_MIN_DAYS).max(AUDIT_RETENTION_MAX_DAYS).nullable() });

export interface AuditEventDto {
  schemaVersion: 1;
  eventId: string;
  occurredAt: string;
  recordedAt: string;
  tenantId: string;
  actor: { userId: string; role: "admin" | "member" | "system" };
  action: string;
  outcome: "success" | "denied" | "failed";
  status: number;
  targetIds: string[];
  clientIp?: string;
  detail?: Record<string, number>;
}

export interface ListAuditEventsResponse {
  events: AuditEventDto[];
  nextCursor?: string;
}

export interface AuditSiemConfigDto {
  url: string;
  enabled: boolean;
  hasSecret: boolean;
  hasBearerToken: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GetAuditSiemResponse {
  config: AuditSiemConfigDto | null;
}

export interface TestAuditSiemResponse {
  ok: boolean;
  status?: number;
  reason?: string;
}

export interface AuditRetentionResponse {
  days: number | null;
  isDefault?: boolean;
}

export interface AuditStatusResponse {
  backlog: number;
  lastDeliveredAt?: string;
  parkedRanges: number;
  lastError?: string;
}

// CASL ability rules (docs/adr/0004-rbac-library-casl.md;
// spec-accounts.md "Authorization model (CASL)"). Per design principle 3
// ("Authorization rules are pure domain logic, not a port"): there is
// exactly one implementation of "what can an admin/member do," so this is a
// plain function, unit-tested directly — no port/adapter pair, per
// architecture rule's "apply DDD, don't cargo-cult it" (no plausible second
// "authorization engine" here).
//
// Every mutating accounts/app use case builds the ability from the acting
// user's `role` (resolved from their Session -> User lookup, never
// caller-claimed) and calls `assertCan` before touching any repository —
// this is the ONE call site every such use case goes through
// (spec-accounts.md "Authorization model (CASL)").

import { AbilityBuilder, createMongoAbility, type MongoAbility } from "@casl/ability";

import { ForbiddenError } from "./errors.js";
import type { Role } from "./role.js";

/**
 * The subjects/actions this module's CASL rules are closed over. Kept as a
 * loose `[string, string]` tuple (via `createMongoAbility`'s default typing)
 * rather than a narrower generic — spec-accounts.md's own code block (copied
 * verbatim below) does not parameterize `AbilityBuilder`/`createMongoAbility`
 * either, and CASL's headroom for later conditional/ABAC-style rules
 * (docs/adr/0004 "Consequences") is exactly the point of not over-narrowing
 * this type now.
 */
export type AppAbility = MongoAbility;

/**
 * Canonical action/subject pair for connector-health remediation (retry
 * sync, clear quarantine, redeliver parked events — spec-connector-
 * health.md Decision 2/3). Shared by every call site that checks or
 * constructs it (the three accounts/app use cases, connector-action-
 * handlers.ts's own HTTP-boundary pre-check, and the ability rule below)
 * instead of each independently hardcoding the literal string pair — a
 * future refinement (e.g. splitting this into separate per-action
 * abilities so retry/redeliver can be gated independently from clear-
 * quarantine) only has one pair to change, not four.
 */
export const CONNECTOR_HEALTH_ACTION = "manage";
export const CONNECTOR_HEALTH_SUBJECT = "ConnectorHealth";

/**
 * Builds the ability for a given role. Copied verbatim from
 * spec-accounts.md's "Authorization model (CASL)" code block — it is already
 * correct TypeScript:
 *
 * - `read Member` — unconditional; any active member can list teammates.
 * - `read TenantSettings` — unconditional (spec-licensing.md Decision 5:
 *   GetLicenseStatus is informational, not a mutation — added here, not in
 *   spec-accounts.md's own original code block).
 * - `read FactConflict` — unconditional (spec-reconciliation.md decision 7:
 *   ListConflicts is visibility, not a management action — "open to any
 *   active member, same openness as GetLicenseStatus" — same shape as `read
 *   TenantSettings` above).
 * - `read ConnectorHealth` — unconditional (spec-connector-health.md
 *   Decision 2: "read, 'ConnectorHealth' — granted to both admin and member
 *   roles (visibility decision)" — same openness as `read TenantSettings`/
 *   `read FactConflict` above; `manage ConnectorHealth` (admin-only, gating
 *   the three remediation use cases: retry/clear-quarantine/redeliver) is
 *   added by a later work package once those use cases exist).
 * - `invite Member`, `changeRole Member`, `remove Member`, `manage ApiKey`,
 *   `manage TenantSettings`, `manage WebhookContainer`, `manage WebhookToken`,
 *   `dismiss FactConflict`, `revert FactConflict` — admin only.
 *
 * `manage WebhookContainer`/`manage WebhookToken` (plan-deliver-webhook-
 * connector.md "Phase 3") gate the six thin management-plane wrappers in
 * app/create-webhook-container.ts etc. — same admin-only shape as `manage
 * ApiKey` above, since a webhook container/token is exactly as privileged a
 * management-plane object as an API key (it mints a durable ingestion
 * credential for the tenant).
 *
 * `dismiss FactConflict`/`revert FactConflict` (spec-reconciliation.md
 * decision 7) gate DismissConflict/RevertResolution — specific-verb rules
 * matching the existing `invite`/`changeRole`/`remove` pattern for `Member`
 * rather than a blanket `manage`, since dismiss and revert are the only two
 * mutations this surface needs.
 *
 * `manage ConnectorHealth` (spec-connector-health.md Decision 2/3;
 * plan-deliver-connector-health.md WP5) gates the three admin-only
 * remediation wrappers — RetryAccountConnectorSync/
 * ClearAccountConnectorQuarantine (this work package) and (WP6)
 * RedeliverAccountParkedEvents — same admin-only shape as `manage ApiKey`/
 * `manage WebhookContainer` above, distinct from the unconditional `read
 * ConnectorHealth` grant above (visibility vs. mutation, same split Decision
 * 2 already draws for every other subject in this file).
 *
 * `read OidcConfig` (spec-sso.md R6) — granted to BOTH roles, unconditionally
 * (same visibility-tier split as `read TenantSettings`/`read ConnectorHealth`
 * above): any active member can see whether/how their tenant's SSO is
 * configured. `manage OidcConfig` (R3/R4/R6) gates
 * ConfigureOidc/UpdateOidcConfig/DisableOidc — admin-only, same shape as
 * `manage ApiKey`/`manage WebhookContainer` above, since an OIDC client
 * secret is exactly as privileged a management-plane object as an API key.
 *
 * `read LlmUsage` (docs/specs/spec-llm-usage-dashboard.md Decision 2) —
 * granted to BOTH roles, unconditionally, same visibility-tier split as
 * `read TenantSettings`/`read FactConflict`/`read ConnectorHealth`/`read
 * OidcConfig` above: LLM cost/usage is a shared operational concern, not an
 * admin-only secret. No corresponding `manage LlmUsage` rule exists — this
 * feature has nothing to mutate (Non-goals).
 *
 * `manage WikiConfluenceExportConfig` (docs/plans/plan-complete-wiki.md
 * Phase 4; spec-accounts.md Decision log #26) gates
 * CreateWikiConfluenceExportConfig/UpdateWikiConfluenceExportConfig/
 * DisableWikiConfluenceExportConfig — admin-only, same shape as `manage
 * ApiKey`/`manage WebhookContainer`/`manage OidcConfig` above, since a
 * Confluence API token is exactly as privileged a management-plane object.
 * No unconditional `read WikiConfluenceExportConfig` grant exists (unlike
 * `ConnectorHealth`/`OidcConfig`'s own visibility-tier reads) — this phase
 * builds no standalone read use case; the created/updated config is
 * returned directly by the mutating calls themselves.
 *
 * `manage OAuthClient` (docs/plans/plan-oidc-machine-credentials.md Phase 3;
 * spec-oidc-machine-credentials.md Decision 8) gates
 * RegisterAccountOAuthClient/ListAccountOAuthClients/RevokeAccountOAuthClient
 * — admin-only, same shape as `manage ApiKey`/`manage WebhookContainer`/
 * `manage OidcConfig`/`manage WikiConfluenceExportConfig` above, since a
 * registered OAuth client is exactly as privileged a management-plane object
 * as an API key (it's a standing machine credential for the tenant). No
 * unconditional `read OAuthClient` grant exists (same "no standalone read
 * use case" shape as `WikiConfluenceExportConfig` above) — list is itself
 * gated by `manage`, not split into a separate visibility tier.
 *
 * `read EnrichmentLayerConfig` (docs/plans/plan-improve-code-indexing.md
 * Phase 3) — granted to BOTH roles, unconditionally: an admin's toggle
 * choice for Layer 2/4 enrichment is something a member should be able to
 * see, same visibility-tier shape as `read TenantSettings`/`read
 * ConnectorHealth`/`read OidcConfig`/`read LlmUsage` above. `manage
 * EnrichmentLayerConfig` gates UpdateEnrichmentLayerConfig — admin-only, same
 * shape as `manage ApiKey`/`manage WebhookContainer`/`manage OidcConfig`
 * above. A NEW, dedicated subject rather than a reuse of `TenantSettings`
 * (the plan's own Assumptions section: `manage TenantSettings` has zero real
 * consumers today, and every comparable tenant-level setting already gets
 * its own dedicated subject).
 */
export function defineAbilityFor(role: Role): AppAbility {
  const { can, build } = new AbilityBuilder(createMongoAbility);
  can("read", "Member");
  // spec-licensing.md Decision 5: license status is informational, not a
  // mutation — granted to BOTH roles, unconditionally, same as `read Member`
  // above (not inside the `role === "admin"` block below).
  can("read", "TenantSettings");
  // spec-reconciliation.md decision 7: conflict visibility is informational,
  // not a mutation — granted to BOTH roles, unconditionally, same shape as
  // `read TenantSettings` above.
  can("read", "FactConflict");
  // spec-connector-health.md Decision 2: connector health visibility is
  // informational, not a mutation — granted to BOTH roles, unconditionally,
  // same shape as `read TenantSettings`/`read FactConflict` above.
  can("read", "ConnectorHealth");
  // spec-sso.md R6: OIDC config visibility is informational, not a mutation
  // — granted to BOTH roles, unconditionally, same shape as `read
  // TenantSettings`/`read FactConflict`/`read ConnectorHealth` above.
  can("read", "OidcConfig");
  // spec-llm-usage-dashboard.md Decision 2: LLM usage/cost visibility is
  // informational, not a mutation — granted to BOTH roles, unconditionally,
  // same shape as `read TenantSettings`/`read FactConflict`/`read
  // ConnectorHealth`/`read OidcConfig` above.
  can("read", "LlmUsage");
  // spec-activity.md: the "what is happening now" read model, both roles.
  can("read", "Activity");
  // docs/plans/plan-improve-code-indexing.md Phase 3: an admin's Layer 2/4
  // toggle choice is informational, not a mutation — granted to BOTH roles,
  // unconditionally, same shape as `read TenantSettings`/`read
  // FactConflict`/`read ConnectorHealth`/`read OidcConfig`/`read LlmUsage`
  // above.
  can("read", "EnrichmentLayerConfig");
  // docs/plans/plan-container-indexing-policy.md Phase 4: which containers are
  // kept away from LLMs is informational for members, same shape as above.
  can("read", "IndexingPolicy");
  // docs/plans/plan-project-onboarding.md Phase 5: project visibility is informational for members.
  can("read", "Project");
  // spec-agent-notes.md D13: members issue, list and revoke agent keys; WHICH keys
  // (their own) is enforced in the use cases, not here. Admins get `manage` below.
  can("create", "AgentKey");
  can("read", "AgentKey");
  can("revoke", "AgentKey");
  if (role === "admin") {
    can("manage", "AgentKey");
    can("invite", "Member");
    can("changeRole", "Member");
    can("remove", "Member");
    can("manage", "ApiKey");
    can("manage", "TenantSettings");
    can("manage", "WebhookContainer");
    can("manage", "WebhookToken");
    can("dismiss", "FactConflict");
    can("revert", "FactConflict");
    can(CONNECTOR_HEALTH_ACTION, CONNECTOR_HEALTH_SUBJECT);
    // spec-sso.md R3/R4/R6 — gates ConfigureOidc/UpdateOidcConfig/DisableOidc.
    can("manage", "OidcConfig");
    // docs/plans/plan-complete-wiki.md Phase 4 — gates
    // CreateWikiConfluenceExportConfig/UpdateWikiConfluenceExportConfig/
    // DisableWikiConfluenceExportConfig.
    can("manage", "WikiConfluenceExportConfig");
    // docs/plans/plan-oidc-machine-credentials.md Phase 3 — gates
    // RegisterAccountOAuthClient/ListAccountOAuthClients/
    // RevokeAccountOAuthClient.
    can("manage", "OAuthClient");
    // docs/plans/plan-improve-code-indexing.md Phase 3 — gates
    // UpdateEnrichmentLayerConfig.
    can("manage", "EnrichmentLayerConfig");
    // docs/plans/plan-container-indexing-policy.md Phase 4 — gates
    // Set/DeleteContainerIndexingPolicy and SetTenantIndexingDefault.
    can("manage", "IndexingPolicy");
    // docs/plans/plan-project-onboarding.md Phase 5 — gates every project wrapper in app/projects.ts.
    can("manage", "Project");
    // docs/plans/plan-conventions-sourced-rules.md R18/R19 - ConventionRule is admin-only for BOTH `read` and `manage`: a pending quote is
    // untrusted repository text awaiting a human decision, and members have no business with it (no unconditional `read` grant above).
    can("read", "ConventionRule");
    can("manage", "ConventionRule");
    // spec-connector-health.md diagnostic amendment - failing-document source ids and raw error text are admin-only
    // diagnostics; no unconditional member grant (unlike `read ConnectorHealth`).
    can("read", "ConnectorDiagnostics");
  }
  return build();
}

/**
 * The ONE call site every mutating accounts/app use case goes through
 * (spec-accounts.md "Authorization model (CASL)"). Throws
 * {@link ForbiddenError} before any repository is touched if the ability
 * check fails.
 */
export function assertCan(ability: AppAbility, action: string, subject: string): void {
  if (!ability.can(action, subject)) {
    throw new ForbiddenError(action, subject);
  }
}

// Wiring for the authorization law (NOT a law file): every mutating accounts/app use case over its real
// Postgres adapter, and one OPS entry per use case that calls it on a target tenant's ids, acting with the
// session's role and tenant (never the target's), as the HTTP handlers do.
import { StaticConnectorInstanceSource } from "../../packages/connectors/runtime/src/domain/connector-instance-source.ts";
import { randomUUID } from "node:crypto";

import { ChangeRole } from "../../packages/accounts/src/app/change-role.ts";
import { ClearAccountConnectorQuarantine } from "../../packages/accounts/src/app/clear-account-connector-quarantine.ts";
import { CreateAccountWebhookContainer } from "../../packages/accounts/src/app/create-webhook-container.ts";
import { CreateWikiConfluenceExportConfig } from "../../packages/accounts/src/app/create-wiki-confluence-export-config.ts";
import { DisableAccountWebhookContainer } from "../../packages/accounts/src/app/disable-webhook-container.ts";
import { DisableWikiConfluenceExportConfig } from "../../packages/accounts/src/app/disable-wiki-confluence-export-config.ts";
import { DismissConflict } from "../../packages/accounts/src/app/dismiss-conflict.ts";
import { DeleteContainerIndexingPolicy, SetContainerIndexingPolicy, SetTenantIndexingDefault } from "../../packages/accounts/src/app/indexing-policy.ts";
import { InviteMember } from "../../packages/accounts/src/app/invite-member.ts";
import { IssueAccountApiKey } from "../../packages/accounts/src/app/issue-api-key.ts";
import { IssueWebhookToken } from "../../packages/accounts/src/app/issue-webhook-token.ts";
import { RedeliverAccountParkedEvents } from "../../packages/accounts/src/app/redeliver-account-parked-events.ts";
import { RegisterAccountOAuthClient } from "../../packages/accounts/src/app/register-oauth-client.ts";
import { RemoveMember } from "../../packages/accounts/src/app/remove-member.ts";
import { ResolveSession } from "../../packages/accounts/src/app/resolve-session.ts";
import { RetryAccountConnectorSync } from "../../packages/accounts/src/app/retry-account-connector-sync.ts";
import { RevertResolution } from "../../packages/accounts/src/app/revert-resolution.ts";
import { RevokeAccountApiKey } from "../../packages/accounts/src/app/revoke-api-key.ts";
import { RevokeInvitation } from "../../packages/accounts/src/app/revoke-invitation.ts";
import { RevokeAccountOAuthClient } from "../../packages/accounts/src/app/revoke-oauth-client.ts";
import { RevokeWebhookToken } from "../../packages/accounts/src/app/revoke-webhook-token.ts";
import { UpdateEnrichmentLayerConfig } from "../../packages/accounts/src/app/update-enrichment-layer-config.ts";
import { UpdateAccountWebhookContainer } from "../../packages/accounts/src/app/update-webhook-container.ts";
import { UpdateWikiConfluenceExportConfig } from "../../packages/accounts/src/app/update-wiki-confluence-export-config.ts";
import { PgInvitationRepository } from "../../packages/accounts/src/adapters/postgres/pg-invitation-repository.ts";
import { ClearConnectorQuarantine } from "../../packages/connectors/runtime/src/app/clear-connector-quarantine.ts";
import { RetryConnectorSync } from "../../packages/connectors/runtime/src/app/retry-connector-sync.ts";
import { PgPushInboxStore } from "../../packages/connectors/runtime/src/adapters/postgres/pg-push-inbox-store.ts";
import { PgSyncStateStore } from "../../packages/connectors/runtime/src/adapters/postgres/pg-sync-state-store.ts";
import { PARKED_NEXT_ATTEMPT_AT } from "../../packages/connectors/runtime/src/domain/push-inbox-store.ts";
import { RedeliverParkedEvents } from "../../packages/connectors/webhook/src/app/redeliver-parked-events.ts";
import { WebhookContainerAdminService } from "../../packages/connectors/webhook/src/app/webhook-container-admin.ts";
import { PgWebhookContainerStore } from "../../packages/connectors/webhook/src/adapters/postgres/pg-webhook-container-store.ts";
import { RegisterOAuthClient } from "../../packages/identity/src/app/register-oauth-client.ts";
import { PgApiKeyIssuer } from "../../packages/identity/src/adapters/postgres/pg-api-key-issuer.ts";
import { PgApiKeyRevoker } from "../../packages/identity/src/adapters/postgres/pg-api-key-revoker.ts";
import { PgOAuthClientRevoker } from "../../packages/identity/src/adapters/postgres/pg-oauth-client-revoker.ts";
import { PgOAuthClientStore } from "../../packages/identity/src/adapters/postgres/pg-oauth-client-store.ts";
import { PgWebhookTokenIssuer } from "../../packages/identity/src/adapters/postgres/pg-webhook-token-issuer.ts";
import { PgWebhookTokenRevoker } from "../../packages/identity/src/adapters/postgres/pg-webhook-token-revoker.ts";
import { PgConflictAdmin } from "../../packages/indexing/src/adapters/postgres/pg-conflict-admin.ts";
import { PgContainerIndexingPolicyStore } from "../../packages/indexing/src/adapters/postgres/pg-container-indexing-policy-store.ts";
import { PgEnrichmentLayerConfigStore } from "../../packages/indexing/src/adapters/postgres/pg-enrichment-layer-config-store.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ConfluenceExportConfigAdminService } from "../../packages/wiki/src/app/confluence-export-config-admin.ts";
import { PgConfluenceExportConfigStore } from "../../packages/wiki/src/adapters/postgres/pg-confluence-export-config-store.ts";
import { PgConfluenceExportPageMapStore } from "../../packages/wiki/src/adapters/postgres/pg-confluence-export-page-map-store.ts";
import type { FakeIdp, Sso } from "./sso-support.ts";

export function wire(s: Sso, idp: FakeIdp, tenantIds: string[]) {
  const pool = s.pool;
  const pools = { default: pool };
  const tenantResolver = new PgTenantResolver(pool);
  const clock = s.clock;
  const counter = { add: () => {} };
  const cipher = { encrypt: (v: string) => Buffer.from(v), decrypt: (b: Buffer) => b.toString() };
  const background: string[] = [];
  let redelivery: Promise<unknown> = Promise.resolve();

  const invitationRepository = new PgInvitationRepository(pool, pool);
  const webhookContainerStore = new PgWebhookContainerStore(pool);
  const webhookContainerAdmin = new WebhookContainerAdminService({ webhookContainerStore, signingSecretCipher: cipher });
  const syncStateStore = new PgSyncStateStore(pools, tenantResolver);
  const pushInboxStore = new PgPushInboxStore(pools, tenantResolver);
  const confluenceExportConfigAdmin = new ConfluenceExportConfigAdminService({
    confluenceExportConfigStore: new PgConfluenceExportConfigStore(pools, tenantResolver),
    confluenceExportCredentialCipher: cipher,
    confluenceExportPageMapStore: new PgConfluenceExportPageMapStore(pools, tenantResolver),
  });
  const conflictAdmin = new PgConflictAdmin(pools, tenantResolver);
  const policyAdmin = new PgContainerIndexingPolicyStore(pools, tenantResolver);
  const oauthVerifier = { verify: async () => ({ subject: "svc" }), decodeUnverified: () => null };
  const oauthRegistrar = new RegisterOAuthClient({ discover: async () => ({ ok: true }) }, oauthVerifier, new PgOAuthClientStore(pool), counter);

  // The real RetryConnectorSync; its sync stops at the tenant gate, which records who it was started for.
  const retryConnectorSync = new RetryConnectorSync({
    connectorRegistry: {} as never,
    syncStateStore,
    documentIngest: {} as never,
    tenantResolver: { resolve: async (id: string) => { background.push(id); return { ok: false, reason: "suspended" }; } } as never,
    instanceSource: new StaticConnectorInstanceSource(tenantIds.map((tenantId) => ({
      connectorInstance: `inst-${tenantId}`,
      tenantId,
      source: "github",
      defaultContextDefaults: { scopes: ["general"], trustTier: 2, sensitivity: "internal" } as never,
      containers: [{ containerKey: "repo", contextDefaultsOverride: {}, syncIntervalMs: 1, sweepIntervalMs: 1, backfillMaxPagesPerHour: 1 }],
    }))),
    clock,
    randomSource: { next: () => 0 } as never,
  });
  const redeliverParkedEvents = new RedeliverParkedEvents({
    pushInboxStore: {
      unparkContainer: (tenantId, containerRef, asOf) => {
        const p = pushInboxStore.unparkContainer(tenantId, containerRef, asOf);
        redelivery = p;
        return p;
      },
    },
    deliverPushEvents: { drainContainer: async (tenantId: string) => { background.push(tenantId); } } as never,
    webhookContainerStore,
    clock,
  });
  const redeliver = new RedeliverAccountParkedEvents({ redeliverParkedEvents });

  return {
    background,
    resolveSession: new ResolveSession({ sessionStore: s.sessionStore, clock }),
    changeRole: new ChangeRole({ userRepository: s.users }),
    removeMember: new RemoveMember({ userRepository: s.users, sessionStore: s.sessionStore }),
    inviteMember: new InviteMember({ invitationRepository, secureTokenGenerator: { next: () => randomUUID() }, clock, invitationTtlMs: 86_400_000, emailSender: { send: async () => {} } as never }),
    revokeInvitation: new RevokeInvitation({ invitationRepository }),
    configureOidc: s.configure,
    updateOidc: s.update,
    disableOidc: s.disable,
    issueKey: new IssueAccountApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) }),
    revokeKey: new RevokeAccountApiKey({ apiKeyRevoker: new PgApiKeyRevoker(pool) }),
    issueHook: new IssueWebhookToken({ webhookTokenIssuer: new PgWebhookTokenIssuer(pool) }),
    revokeHook: new RevokeWebhookToken({ webhookTokenRevoker: new PgWebhookTokenRevoker(pool) }),
    registerClient: new RegisterAccountOAuthClient({ oauthClientRegistrar: oauthRegistrar }),
    revokeClient: new RevokeAccountOAuthClient({ oauthClientRevoker: new PgOAuthClientRevoker(pool) }),
    createContainer: new CreateAccountWebhookContainer({ webhookContainerAdmin }),
    updateContainer: new UpdateAccountWebhookContainer({ webhookContainerAdmin }),
    disableContainer: new DisableAccountWebhookContainer({ webhookContainerAdmin }),
    createExport: new CreateWikiConfluenceExportConfig({ confluenceExportConfigAdmin }),
    updateExport: new UpdateWikiConfluenceExportConfig({ confluenceExportConfigAdmin }),
    disableExport: new DisableWikiConfluenceExportConfig({ confluenceExportConfigAdmin }),
    dismissConflict: new DismissConflict({ conflictAdmin }),
    revertResolution: new RevertResolution({ conflictAdmin }),
    retrySync: new RetryAccountConnectorSync({ retryConnectorSync }),
    clearQuarantine: new ClearAccountConnectorQuarantine({ clearConnectorQuarantine: new ClearConnectorQuarantine({ syncStateStore }) }),
    redeliver: {
      async execute(input: Parameters<RedeliverAccountParkedEvents["execute"]>[0]) {
        redelivery = Promise.resolve();
        await redeliver.execute(input);
        await redelivery;
      },
    },
    updateLayers: new UpdateEnrichmentLayerConfig({ enrichmentLayerConfigAdmin: new PgEnrichmentLayerConfigStore(pools, tenantResolver) }),
    setPolicy: new SetContainerIndexingPolicy({ admin: policyAdmin, auditLog: () => {} }),
    deletePolicy: new DeleteContainerIndexingPolicy({ admin: policyAdmin, auditLog: () => {} }),
    setTenantDefault: new SetTenantIndexingDefault({ admin: policyAdmin, auditLog: () => {} }),

    /** Sync state, parked events and conflicts have no management "create": plain fixture rows.
     *  Returns [an unresolved conflict, a revertible supersession]. */
    async seedIndexing(tenantId: string): Promise<string[]> {
      await pool.query("INSERT INTO connector_sync_state (tenant_id, connector_instance, container_key, quarantined, consecutive_failures) VALUES ($1, $2, 'repo', true, 5)", [tenantId, `inst-${tenantId}`]);
      await pool.query(
        "INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, attempts, next_attempt_at) SELECT tenant_id, 'webhook', id::text, '{}', 9, $2 FROM webhook_container WHERE tenant_id = $1",
        [tenantId, PARKED_NEXT_ATTEMPT_AT],
      );
      const conflicts: string[] = [];
      for (const disposition of ["unresolved", "supersede"]) {
        const facts = [randomUUID(), randomUUID()].sort();
        for (const id of facts) await pool.query("INSERT INTO fact_context (id, tenant_id, subject_type, subject_id, asserted_at) VALUES ($1, $2, 'chunk', $3, now())", [id, tenantId, randomUUID()]);
        if (disposition === "supersede") await pool.query("INSERT INTO fact_supersessions (tenant_id, superseding_id, superseded_id, detected_by) VALUES ($1, $2, $3, 'reconciliation')", [tenantId, facts[0], facts[1]]);
        const { rows } = await pool.query("INSERT INTO fact_conflicts (tenant_id, fact_a_id, fact_b_id, disposition, reasoning) VALUES ($1, $2, $3, $4, 'law') RETURNING id", [tenantId, facts[0], facts[1], disposition]);
        conflicts.push(rows[0].id);
      }
      return conflicts;
    },
  };
}

export type Management = ReturnType<typeof wire>;

export interface Session { role: "admin" | "member"; tenantId: string; userId: string }
export interface Targets {
  id: string;
  userIds: string[];
  invitationIds: string[];
  keyIds: string[];
  hookIds: string[];
  clientIds: string[];
  containerIds: string[];
  conflictIds: string[];
}
type Op = (m: Management, session: Session, target: Targets, domain: string) => Promise<unknown>;

const as = (s: Session) => ({ actingRole: s.role, tenantId: s.tenantId });
const latest = (ids: string[]) => ids.at(-1) ?? randomUUID();
const any = (ids: string[]) => ids[Math.floor(ids.length / 2)] ?? randomUUID();
/** Records an id a use case created, under the tenant it was created in (the actor's). */
const own = (s: Session, target: Targets) => (s.tenantId === target.id ? target : undefined);

const oidc = (tenantDomain: string) => ({ issuer: `https://idp.${tenantDomain}`, clientId: "client", clientSecret: "secret", allowedEmailDomain: tenantDomain });
const container = { fieldMapping: { sourceId: "id", content: "body" }, format: "markdown" as const, scopes: ["general"], trustTier: 2 as const, sensitivity: "internal" as const };
const exportConfig = { baseUrl: "https://example.atlassian.net/wiki", spaceKey: "KB", rootPageId: "1" };

export const OPS: Record<string, Op> = {
  changeRoleToMember: (m, s, t) => m.changeRole.execute({ ...as(s), targetUserId: any(t.userIds), newRole: "member" }),
  changeRoleToAdmin: (m, s, t) => m.changeRole.execute({ ...as(s), targetUserId: latest(t.userIds), newRole: "admin" }),
  removeMember: (m, s, t) => m.removeMember.execute({ ...as(s), targetUserId: latest(t.userIds) }),
  invite: async (m, s, t) => {
    const { invitationId } = await m.inviteMember.execute({ ...as(s), actingUserId: s.userId, email: `${randomUUID()}@law.test`, role: "member" });
    own(s, t)?.invitationIds.push(invitationId);
  },
  revokeInvitation: (m, s, t) => m.revokeInvitation.execute({ ...as(s), invitationId: latest(t.invitationIds) }),
  configureOidc: (m, s, _t, domain) => m.configureOidc.execute({ ...as(s), ...oidc(domain) }),
  updateOidc: (m, s, _t, domain) => m.updateOidc.execute({ ...as(s), ...oidc(domain), clientId: randomUUID() }),
  disableOidc: (m, s) => m.disableOidc.execute(as(s)),
  issueApiKey: async (m, s, t) => {
    const k = await m.issueKey.execute({ ...as(s), accessLevel: "internal", subject: "law" });
    own(s, t)?.keyIds.push(k.id);
  },
  revokeApiKey: (m, s, t) => m.revokeKey.execute({ ...as(s), keyId: latest(t.keyIds) }),
  issueWebhookToken: async (m, s, t) => {
    const k = await m.issueHook.execute({ ...as(s), containerId: latest(t.containerIds) });
    own(s, t)?.hookIds.push(k.id);
  },
  revokeWebhookToken: (m, s, t) => m.revokeHook.execute({ ...as(s), tokenId: latest(t.hookIds) }),
  registerOAuthClient: async (m, s, t) => {
    const res = await m.registerClient.execute({ ...as(s), issuer: "https://idp.law.test", clientId: randomUUID(), accessLevel: "internal", proofToken: "proof" });
    if (res.ok) own(s, t)?.clientIds.push(res.record.id);
  },
  revokeOAuthClient: (m, s, t) => m.revokeClient.execute({ ...as(s), id: latest(t.clientIds) }),
  createContainer: async (m, s, t) => {
    const c = await m.createContainer.execute({ ...as(s), ...container, name: "law" });
    own(s, t)?.containerIds.push(c.id);
  },
  updateContainer: (m, s, t) => m.updateContainer.execute({ ...as(s), ...container, id: any(t.containerIds), name: randomUUID() }),
  disableContainer: (m, s, t) => m.disableContainer.execute({ ...as(s), id: any(t.containerIds) }),
  createExport: (m, s) => m.createExport.execute({ ...as(s), ...exportConfig, apiToken: "sixteen-char-token" }),
  updateExport: (m, s) => m.updateExport.execute({ ...as(s), ...exportConfig, spaceKey: "OTHER" }),
  disableExport: (m, s) => m.disableExport.execute(as(s)),
  dismissConflict: (m, s, t) => m.dismissConflict.execute({ ...as(s), conflictId: t.conflictIds[0] ?? randomUUID(), note: "law" }),
  revertResolution: (m, s, t) => m.revertResolution.execute({ ...as(s), conflictId: t.conflictIds[1] ?? randomUUID(), note: "law" }),
  retrySync: (m, s, t) => m.retrySync.execute({ ...as(s), connectorInstance: `inst-${t.id}`, containerKey: "repo" }),
  clearQuarantine: (m, s, t) => m.clearQuarantine.execute({ ...as(s), connectorInstance: `inst-${t.id}`, containerKey: "repo" }),
  redeliverParked: (m, s, t) => m.redeliver.execute({ ...as(s), id: t.containerIds[0]! }),
  updateEnrichmentLayers: (m, s) => m.updateLayers.execute({ ...as(s), source: "github", layer2Enabled: false }),
  setContainerPolicy: (m, s) => m.setPolicy.execute({ ...as(s), actingUserId: s.userId, source: "github", containerKey: "repo", llmEnrichment: false }),
  deleteContainerPolicy: (m, s) => m.deletePolicy.execute({ ...as(s), actingUserId: s.userId, source: "github", containerKey: "repo" }),
  setTenantIndexingDefault: (m, s) => m.setTenantDefault.execute({ ...as(s), actingUserId: s.userId, llmEnrichmentDefault: false }),
};

/** Run once per tenant at setup, by its own admin. */
export const SEEDED = ["invite", "configureOidc", "issueApiKey", "createContainer", "issueWebhookToken", "registerOAuthClient", "createExport", "setContainerPolicy", "updateEnrichmentLayers", "setTenantIndexingDefault"];

// OnboardWikiTenant — a minimal, additive management use case (task brief:
// "there's no existing 'provision wiki ingress'/'onboard a wiki tenant'
// management use case anywhere yet; you may need to add a minimal one,
// analogous to Phase 4's ProvisionTenant/IssueApiKey additive management use
// cases, to keep this E2E rule-8-clean rather than reaching into wiki/'s
// internals with raw SQL"). Thin — a direct pass-through to
// `StructureStore.upsertTenantConfig` (already `wiki.tenant_config`'s
// documented writer for "a tenant's INITIAL status (go-live setup)" —
// domain/ports.ts's own doc comment), exposed as its own app-layer class so
// a caller (the Phase 6 wiki system E2E) provisions a tenant's wiki config
// through a public wiki/ entry point, never by calling the Postgres adapter
// directly from outside this module.
//
// JUDGMENT CALL (see this stage's final report): defaults `status` to
// `"active"` rather than `"go-live-pending"` — this use case exists to seed
// a tenant that can immediately serve reads through `/wiki`'s HTTP edge
// (this stage's own E2E). NOTE (plan-compliance gap-fix, spec-wiki.md FR7):
// go-live-pending vs. active IS now enforced in the request path — edge.ts's
// `resolveWikiRequest` rejects a go-live-pending tenant's requests outright
// (`WikiAuthError("go_live_pending")`, 403) before any `WikiContent` call —
// so a caller of this use case that passes `"go-live-pending"` explicitly
// gets a real dry-run/preview-only tenant, not a cosmetic status flag.
// `EvaluateGoLiveReadiness`'s automatic pending->active convergence gate (or
// its human-override valve, both reachable via
// ../../../apps/server/src/tooling/wiki-admin-cli.ts) remains the only way a
// tenant onboarded here as `"go-live-pending"` starts serving live traffic.
import type { AccessLevel, TenantConfigRecord, TenantConfigStatus } from "../domain/dtos.js";
import type { StructureStore } from "../domain/ports.js";

export interface OnboardWikiTenantDeps {
  structureStore: Pick<StructureStore, "upsertTenantConfig">;
}

export class OnboardWikiTenant {
  constructor(private readonly deps: OnboardWikiTenantDeps) {}

  async execute(tenantId: string, accessLevel: AccessLevel, status: TenantConfigStatus = "active"): Promise<TenantConfigRecord> {
    return this.deps.structureStore.upsertTenantConfig(tenantId, accessLevel, status);
  }
}

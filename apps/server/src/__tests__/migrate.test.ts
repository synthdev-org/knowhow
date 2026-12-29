// Phase 0 D5 (docs/plans/plan-phase-0.md §D5) — unit coverage for the
// migration runner harness. Zero migration files exist anywhere yet (no
// module owns a table in Phase 0), so this cannot be exercised end-to-end
// against real SQL — per docs/rules/rule-testing.md, that makes it exactly
// the kind of pure logic that belongs at the unit layer, faked at the pg
// client port (rule-testing rule 4) rather than reached for a real DB
// (rule 7's integration layer is for adapters, not this bootstrap logic).

import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { discoverModuleMigrations, runMigrations } from "../bootstrap/migrate.js";
import { getOrderedModules } from "../bootstrap/migration-order.js";
import type { PgClient } from "../bootstrap/platform-bootstrap.js";

// Real fs is mocked at the module boundary (a port, per rule-testing rule 4)
// so we can simulate a module *having* migration files — the only way to
// exercise discoverModuleMigrations' filter/sort/map pipeline and
// runMigrations' apply-loop, since every real module has zero .sql files in
// Phase 0. Falls back to the real implementation for any path we don't
// explicitly stage (notably tools/module-graph.json, which getOrderedModules
// still needs to read for real).
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: vi.fn(actual.existsSync),
    readdirSync: vi.fn(actual.readdirSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

import * as fsModule from "node:fs";

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");

afterEach(() => {
  // Restore delegate-to-real-fs behaviour so no test's fake directory leaks
  // into the next test.
  vi.mocked(fsModule.existsSync).mockImplementation(actualFs.existsSync);
  vi.mocked(fsModule.readdirSync).mockImplementation(actualFs.readdirSync as never);
  vi.mocked(fsModule.readFileSync).mockImplementation(actualFs.readFileSync as never);
});

// Computed the same way migrate.ts computes REPO_ROOT (this test file lives
// at the same depth under the repo root as bootstrap/migrate.ts does), so an
// exact-path match here proves both the REPO_ROOT walk and the
// "src/adapters/postgres/migrations" segment in migrate.ts are load-bearing.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../");
const TENANCY_MIGRATIONS_DIR = path.join(
  REPO_ROOT,
  "packages/tenancy/src/adapters/postgres/migrations",
);
const LLM_USAGE_MIGRATIONS_DIR = path.join(
  REPO_ROOT,
  "packages/llm-usage/src/adapters/postgres/migrations",
);
const IDENTITY_MIGRATIONS_DIR = path.join(
  REPO_ROOT,
  "packages/identity/src/adapters/postgres/migrations",
);
const INDEXING_MIGRATIONS_DIR = path.join(
  REPO_ROOT,
  "packages/indexing/src/adapters/postgres/migrations",
);
const CONNECTORS_RUNTIME_MIGRATIONS_DIR = path.join(
  REPO_ROOT,
  "packages/connectors/runtime/src/adapters/postgres/migrations",
);
const WIKI_MIGRATIONS_DIR = path.join(REPO_ROOT, "packages/wiki/src/adapters/postgres/migrations");
const ACCOUNTS_MIGRATIONS_DIR = path.join(
  REPO_ROOT,
  "packages/accounts/src/adapters/postgres/migrations",
);
const PROJECTS_MIGRATIONS_DIR = path.join(REPO_ROOT, "packages/projects/src/adapters/postgres/migrations");
const CONVENTIONS_MIGRATIONS_DIR = path.join(REPO_ROOT, "packages/conventions/src/adapters/postgres/migrations");
const CONNECTORS_WEBHOOK_MIGRATIONS_DIR = path.join(
  REPO_ROOT,
  "packages/connectors/webhook/src/adapters/postgres/migrations",
);

// Modules with real .sql migration files on disk as of this stage (tenancy/
// llm-usage/identity landed in Phase 1; indexing landed in Phase 2 — the
// MVP schema, docs/plans/plan-phase-2.md; connectors-runtime landed in
// Phase 3 — connector_sync_state, docs/plans/plan-phase-3.md; wiki landed in
// Phase 6 — the structural-bookkeeping-only schema, docs/plans/plan-phase-6.md
// §2; accounts landed with spec-accounts.md's acceptance pass — the
// accounts.user/invitation/session/password_reset schema; connectors-webhook
// landed with plan-deliver-webhook-connector.md's Phase 2 — webhook_container
// — and identity/connectors-runtime each gained one more migration of their
// own in that same plan's Phases 1a/1b, `identity.webhook_token` and
// `connector_push_inbox` respectively). Every other module still owns zero
// tables.
const MODULES_WITH_REAL_MIGRATIONS = new Set([
  "tenancy",
  "llm-usage",
  "identity",
  "indexing",
  "connectors-runtime",
  "connectors-webhook",
  "projects",
  "conventions",
  "wiki",
  "accounts",
  "licensing",
]);

describe("discoverModuleMigrations", () => {
  it("returns zero migrations for every real module that owns no table yet (tenancy/llm-usage/identity/indexing/connectors-runtime/wiki/accounts are the current exceptions)", () => {
    for (const moduleName of getOrderedModules()) {
      if (MODULES_WITH_REAL_MIGRATIONS.has(moduleName)) {
        continue;
      }
      expect(discoverModuleMigrations(moduleName)).toEqual([]);
    }
  });

  it("discovers tenancy/'s real migrations on disk, sorted by filename (Phase 1: tenancy.tenant lands for real; 0002: created_at/id index for PgTenantLister's keyset-paginated reconciliation sweep, spec-licensing.md Decision 4)", () => {
    expect(discoverModuleMigrations("tenancy")).toEqual([
      {
        module: "tenancy",
        filename: "0001_create_tenant.sql",
        path: path.join(TENANCY_MIGRATIONS_DIR, "0001_create_tenant.sql"),
      },
      {
        module: "tenancy",
        filename: "0002_add_tenant_created_at_index.sql",
        path: path.join(TENANCY_MIGRATIONS_DIR, "0002_add_tenant_created_at_index.sql"),
      },
    ]);
  });

  it("discovers llm-usage/'s real migrations on disk, sorted by filename (Phase 1: llm_usage_log + llm_pricing land for real; 0003: idx_llm_usage_tenant_status, docs/plans/plan-llm-usage-dashboard.md WP1 Assumption A8; 0004: idx_llm_usage_tenant_time_id, code-review finding; 0005: drops the now-redundant idx_llm_usage_tenant_time, code-review finding)", () => {
    expect(discoverModuleMigrations("llm-usage")).toEqual([
      {
        module: "llm-usage",
        filename: "0001_create_llm_usage_log.sql",
        path: path.join(LLM_USAGE_MIGRATIONS_DIR, "0001_create_llm_usage_log.sql"),
      },
      {
        module: "llm-usage",
        filename: "0002_create_llm_pricing.sql",
        path: path.join(LLM_USAGE_MIGRATIONS_DIR, "0002_create_llm_pricing.sql"),
      },
      {
        module: "llm-usage",
        filename: "0003_add_llm_usage_tenant_status_index.sql",
        path: path.join(LLM_USAGE_MIGRATIONS_DIR, "0003_add_llm_usage_tenant_status_index.sql"),
      },
      {
        module: "llm-usage",
        filename: "0004_add_llm_usage_tenant_time_id_index.sql",
        path: path.join(LLM_USAGE_MIGRATIONS_DIR, "0004_add_llm_usage_tenant_time_id_index.sql"),
      },
      {
        module: "llm-usage",
        filename: "0005_drop_redundant_llm_usage_tenant_time_index.sql",
        path: path.join(LLM_USAGE_MIGRATIONS_DIR, "0005_drop_redundant_llm_usage_tenant_time_index.sql"),
      },
    ]);
  });

  it("discovers identity/'s real migrations on disk, sorted by filename (Phase 1: identity schema ships complete, seam H; 0002: api_key tenant_id index for PgApiKeyLister's tenant-scoped scan; 0003: webhook_token + resolve_webhook_token, plan-deliver-webhook-connector.md Phase 1a; 0004: oauth_client + resolve_oauth_client, plan-oidc-machine-credentials.md Phase 1)", () => {
    expect(discoverModuleMigrations("identity")).toEqual([
      {
        module: "identity",
        filename: "0001_identity_schema.sql",
        path: path.join(IDENTITY_MIGRATIONS_DIR, "0001_identity_schema.sql"),
      },
      {
        module: "identity",
        filename: "0002_api_key_tenant_id_index.sql",
        path: path.join(IDENTITY_MIGRATIONS_DIR, "0002_api_key_tenant_id_index.sql"),
      },
      {
        module: "identity",
        filename: "0003_webhook_token.sql",
        path: path.join(IDENTITY_MIGRATIONS_DIR, "0003_webhook_token.sql"),
      },
      {
        module: "identity",
        filename: "0004_oauth_client.sql",
        path: path.join(IDENTITY_MIGRATIONS_DIR, "0004_oauth_client.sql"),
      },
      {
        module: "identity",
        filename: "0005_agent_key.sql",
        path: path.join(IDENTITY_MIGRATIONS_DIR, "0005_agent_key.sql"),
      },
      {
        module: "identity",
        filename: "0006_api_key_default_scopes.sql",
        path: path.join(IDENTITY_MIGRATIONS_DIR, "0006_api_key_default_scopes.sql"),
      },
      {
        module: "identity",
        filename: "0007_agent_key_memory_write.sql",
        path: path.join(IDENTITY_MIGRATIONS_DIR, "0007_agent_key_memory_write.sql"),
      },
    ]);
  });

  it("discovers indexing/'s real thirty migrations on disk, sorted by filename (Phase 2: documents/chunks/embeddings/fact_context; Layer 2/plan-phase-5.md: propositions/fact_supersessions; Layer 3/plan-phase-5.md: summaries; Layer 4/plan-phase-5.md: entities/links/communities/graph_tenant_resolution; spec-reconciliation.md: fact_conflicts + its narrowed_fact_id column; Decision D1/docs/plans/plan-context-intelligence.md WP3: fact_context.recurrence; Decision D2/WP4: fact_context.components; docs/plans/plan-improve-code-indexing.md Phase 2: enrichment_layer_config; docs/plans/plan-code-ast-analysis.md Phase 4: code_resolution_cursor; docs/plans/plan-workstream-d.md Phase 2: cross_tenant_link_backup; 0024 entity_documents; docs/specs/spec-activity.md: 0025 chunks (tenant_id, created_at) index; docs/plans/plan-agent-notes.md Phase 1: 0026 documents catalog indexes)", () => {
    expect(discoverModuleMigrations("indexing")).toEqual([
      {
        module: "indexing",
        filename: "0001_create_documents.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0001_create_documents.sql"),
      },
      {
        module: "indexing",
        filename: "0002_create_chunks.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0002_create_chunks.sql"),
      },
      {
        module: "indexing",
        filename: "0003_create_embeddings.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0003_create_embeddings.sql"),
      },
      {
        module: "indexing",
        filename: "0004_create_fact_context.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0004_create_fact_context.sql"),
      },
      {
        module: "indexing",
        filename: "0005_create_propositions.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0005_create_propositions.sql"),
      },
      {
        module: "indexing",
        filename: "0006_create_fact_supersessions.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0006_create_fact_supersessions.sql"),
      },
      {
        module: "indexing",
        filename: "0007_create_summaries.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0007_create_summaries.sql"),
      },
      {
        module: "indexing",
        filename: "0008_create_entities.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0008_create_entities.sql"),
      },
      {
        module: "indexing",
        filename: "0009_create_links.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0009_create_links.sql"),
      },
      {
        module: "indexing",
        filename: "0010_create_communities.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0010_create_communities.sql"),
      },
      {
        module: "indexing",
        filename: "0011_create_graph_tenant_resolution.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0011_create_graph_tenant_resolution.sql"),
      },
      {
        module: "indexing",
        filename: "0012_create_fact_conflicts.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0012_create_fact_conflicts.sql"),
      },
      {
        module: "indexing",
        filename: "0013_add_fact_conflicts_narrowed_fact_id.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0013_add_fact_conflicts_narrowed_fact_id.sql"),
      },
      {
        module: "indexing",
        filename: "0014_add_fact_context_recurrence.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0014_add_fact_context_recurrence.sql"),
      },
      {
        module: "indexing",
        filename: "0015_add_fact_context_components.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0015_add_fact_context_components.sql"),
      },
      {
        module: "indexing",
        filename: "0016_create_enrichment_layer_config.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0016_create_enrichment_layer_config.sql"),
      },
      {
        module: "indexing",
        filename: "0017_create_code_resolution_cursor.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0017_create_code_resolution_cursor.sql"),
      },
      {
        module: "indexing",
        filename: "0018_create_cross_tenant_link_backup.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0018_create_cross_tenant_link_backup.sql"),
      },
      {
        module: "indexing",
        filename: "0019_add_chunk_proposition_fts.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0019_add_chunk_proposition_fts.sql"),
      },
      {
        module: "indexing",
        filename: "0020_add_document_ingest_fingerprint.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0020_add_document_ingest_fingerprint.sql"),
      },
      {
        module: "indexing",
        filename: "0021_create_container_indexing_policy.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0021_create_container_indexing_policy.sql"),
      },
      {
        module: "indexing",
        filename: "0022_create_tenant_indexing_default.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0022_create_tenant_indexing_default.sql"),
      },
      {
        module: "indexing",
        filename: "0023_add_document_container_policy_stamp.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0023_add_document_container_policy_stamp.sql"),
      },
      {
        module: "indexing",
        filename: "0024_create_entity_document_provenance.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0024_create_entity_document_provenance.sql"),
      },
      {
        module: "indexing",
        filename: "0025_chunks_tenant_created_at_idx.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0025_chunks_tenant_created_at_idx.sql"),
      },
      {
        module: "indexing",
        filename: "0026_documents_catalog_indexes.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0026_documents_catalog_indexes.sql"),
      },
      {
        module: "indexing",
        filename: "0027_documents_visibility.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0027_documents_visibility.sql"),
      },
      {
        module: "indexing",
        filename: "0028_documents_expires_at.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0028_documents_expires_at.sql"),
      },
      {
        module: "indexing",
        filename: "0029_create_memory_costing_settings.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0029_create_memory_costing_settings.sql"),
      },
      {
        module: "indexing",
        filename: "0030_memory_costing_capture_allowed.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0030_memory_costing_capture_allowed.sql"),
      },
      {
        module: "indexing",
        filename: "0031_documents_group_visibility.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0031_documents_group_visibility.sql"),
      },
      {
        module: "indexing",
        filename: "0032_memory_costing_reflect.sql",
        path: path.join(INDEXING_MIGRATIONS_DIR, "0032_memory_costing_reflect.sql"),
      },
    ]);
  });

  it("discovers connectors-runtime/'s real migrations on disk, sorted by filename (Phase 3: connector_sync_state + its later next_attempt_at backoff column + consecutive_reschedules escalation counter + consecutive_error_runs chronic-quarantine counter + connector_push_inbox, plan-deliver-webhook-connector.md Phase 1b; connector_manifest_reconciliation, plan-webhook-completion.md Phase 3; deleted_count running-total column, plan-webhook-completion.md Phase 3 follow-up; connector_document_status, plan-manage-confluence-index.md WP2)", () => {
    expect(discoverModuleMigrations("connectors-runtime")).toEqual([
      {
        module: "connectors-runtime",
        filename: "0001_create_connector_sync_state.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0001_create_connector_sync_state.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0002_add_next_attempt_at.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0002_add_next_attempt_at.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0003_add_consecutive_reschedules.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0003_add_consecutive_reschedules.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0004_add_consecutive_error_runs.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0004_add_consecutive_error_runs.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0005_create_connector_push_inbox.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0005_create_connector_push_inbox.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0006_create_connector_manifest_reconciliation.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0006_create_connector_manifest_reconciliation.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0007_manifest_reconciliation_deleted_count.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0007_manifest_reconciliation_deleted_count.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0008_create_connector_document_status.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0008_create_connector_document_status.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0009_push_inbox_source_document_index.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0009_push_inbox_source_document_index.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0010_connector_sync_state_run_counts.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0010_connector_sync_state_run_counts.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0011_push_inbox_scopes.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0011_push_inbox_scopes.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0012_push_inbox_visibility.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0012_push_inbox_visibility.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0013_push_inbox_shared.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0013_push_inbox_shared.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0014_push_inbox_expires_at.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0014_push_inbox_expires_at.sql",
        ),
      },
      {
        module: "connectors-runtime",
        filename: "0015_push_inbox_group_id.sql",
        path: path.join(
          CONNECTORS_RUNTIME_MIGRATIONS_DIR,
          "0015_push_inbox_group_id.sql",
        ),
      },
    ]);
  });

  it("discovers projects/'s real migration on disk (spec-projects.md Phase 2: project + project_source), applied after tenancy", () => {
    expect(discoverModuleMigrations("projects")).toEqual([
      {
        module: "projects",
        filename: "0001_create_project.sql",
        path: path.join(PROJECTS_MIGRATIONS_DIR, "0001_create_project.sql"),
      },
      {
        module: "projects",
        filename: "0002_create_project_source_active_tenant_ids_fn.sql",
        path: path.join(PROJECTS_MIGRATIONS_DIR, "0002_create_project_source_active_tenant_ids_fn.sql"),
      },
      {
        module: "projects",
        filename: "0003_create_github_and_source_secrets.sql",
        path: path.join(PROJECTS_MIGRATIONS_DIR, "0003_create_github_and_source_secrets.sql"),
      },
    ]);
    const order = getOrderedModules();
    expect(order.indexOf("projects")).toBeGreaterThan(order.indexOf("tenancy"));
  });

  it("discovers conventions/'s real migration on disk (plan-codebase-conventions.md Phase 2: convention_run), applied after tenancy", () => {
    expect(discoverModuleMigrations("conventions")).toEqual([
      {
        module: "conventions",
        filename: "0001_create_convention_run.sql",
        path: path.join(CONVENTIONS_MIGRATIONS_DIR, "0001_create_convention_run.sql"),
      },
      {
        module: "conventions",
        filename: "0002_convention_run_generation_state.sql",
        path: path.join(CONVENTIONS_MIGRATIONS_DIR, "0002_convention_run_generation_state.sql"),
      },
      {
        module: "conventions",
        filename: "0003_create_convention_rule.sql",
        path: path.join(CONVENTIONS_MIGRATIONS_DIR, "0003_create_convention_rule.sql"),
      },
    ]);
    const order = getOrderedModules();
    expect(order.indexOf("conventions")).toBeGreaterThan(order.indexOf("tenancy"));
  });

  it("discovers connectors-webhook/'s real migrations on disk (plan-deliver-webhook-connector.md Phase 2: webhook_container; health-surface follow-up: health fields; plan-webhook-completion.md Phase 2: HMAC signing columns; plan-webhook-completion.md Phase 4: full-sync manifest reconciliation columns)", () => {
    expect(discoverModuleMigrations("connectors-webhook")).toEqual([
      {
        module: "connectors-webhook",
        filename: "0001_webhook_container.sql",
        path: path.join(CONNECTORS_WEBHOOK_MIGRATIONS_DIR, "0001_webhook_container.sql"),
      },
      {
        module: "connectors-webhook",
        filename: "0002_webhook_container_health_fields.sql",
        path: path.join(CONNECTORS_WEBHOOK_MIGRATIONS_DIR, "0002_webhook_container_health_fields.sql"),
      },
      {
        module: "connectors-webhook",
        filename: "0003_webhook_container_signing.sql",
        path: path.join(CONNECTORS_WEBHOOK_MIGRATIONS_DIR, "0003_webhook_container_signing.sql"),
      },
      {
        module: "connectors-webhook",
        filename: "0004_webhook_container_full_sync.sql",
        path: path.join(CONNECTORS_WEBHOOK_MIGRATIONS_DIR, "0004_webhook_container_full_sync.sql"),
      },
    ]);
  });

  it("discovers wiki/'s real eight migrations on disk, sorted by filename (Phase 6: tenant_config/page/redirect/structure_change_proposal/structure_observation — structural bookkeeping only, plan-phase-6.md §2; docs/plans/plan-complete-wiki.md Phase 4: confluence_export_config; Phase 5: confluence_export_page_map; 0008: confluence_export_config_active_tenant_ids, the SECURITY DEFINER function backing ConfluenceExportConfigStore.listActiveTenantIds's cross-tenant read)", () => {
    expect(discoverModuleMigrations("wiki")).toEqual([
      {
        module: "wiki",
        filename: "0001_create_tenant_config.sql",
        path: path.join(WIKI_MIGRATIONS_DIR, "0001_create_tenant_config.sql"),
      },
      {
        module: "wiki",
        filename: "0002_create_page.sql",
        path: path.join(WIKI_MIGRATIONS_DIR, "0002_create_page.sql"),
      },
      {
        module: "wiki",
        filename: "0003_create_redirect.sql",
        path: path.join(WIKI_MIGRATIONS_DIR, "0003_create_redirect.sql"),
      },
      {
        module: "wiki",
        filename: "0004_create_structure_change_proposal.sql",
        path: path.join(WIKI_MIGRATIONS_DIR, "0004_create_structure_change_proposal.sql"),
      },
      {
        module: "wiki",
        filename: "0005_create_structure_observation.sql",
        path: path.join(WIKI_MIGRATIONS_DIR, "0005_create_structure_observation.sql"),
      },
      {
        module: "wiki",
        filename: "0006_create_confluence_export_config.sql",
        path: path.join(WIKI_MIGRATIONS_DIR, "0006_create_confluence_export_config.sql"),
      },
      {
        module: "wiki",
        filename: "0007_create_confluence_export_page_map.sql",
        path: path.join(WIKI_MIGRATIONS_DIR, "0007_create_confluence_export_page_map.sql"),
      },
      {
        module: "wiki",
        filename: "0008_create_confluence_export_config_active_tenant_ids_fn.sql",
        path: path.join(WIKI_MIGRATIONS_DIR, "0008_create_confluence_export_config_active_tenant_ids_fn.sql"),
      },
    ]);
  });

  it("discovers accounts/'s real migrations on disk, sorted by filename (spec-accounts.md acceptance pass: user/invitation/session/password_reset land for real; 0002: tenant-scoped indexes, 0003: email_in_use pre-check, 0004: single-query resolve_session_with_user; 0005: spec-sso.md R3-R6's accounts.oidc_config, plan-sso-delivery.md Phase 2; 0006: R7-R14's oidc_identity/oidc_login_attempt + nullable password_hash, plan-sso-delivery.md Phase 4; 0007: one active claim per email domain, plan-fix-tenant-sso.md Phase 1)", () => {
    expect(discoverModuleMigrations("accounts")).toEqual([
      {
        module: "accounts",
        filename: "0001_accounts_schema.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0001_accounts_schema.sql"),
      },
      {
        module: "accounts",
        filename: "0002_accounts_indexes.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0002_accounts_indexes.sql"),
      },
      {
        module: "accounts",
        filename: "0003_accounts_email_in_use.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0003_accounts_email_in_use.sql"),
      },
      {
        module: "accounts",
        filename: "0004_accounts_resolve_session_with_user.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0004_accounts_resolve_session_with_user.sql"),
      },
      {
        module: "accounts",
        filename: "0005_accounts_oidc_config.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0005_accounts_oidc_config.sql"),
      },
      {
        module: "accounts",
        filename: "0006_accounts_oidc_login.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0006_accounts_oidc_login.sql"),
      },
      {
        module: "accounts",
        filename: "0007_accounts_oidc_domain_claim.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0007_accounts_oidc_domain_claim.sql"),
      },
      {
        module: "accounts",
        filename: "0008_accounts_oidc_login_binding.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0008_accounts_oidc_login_binding.sql"),
      },
      {
        module: "accounts",
        filename: "0009_accounts_oidc_identity_issuer.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0009_accounts_oidc_identity_issuer.sql"),
      },
      {
        module: "accounts",
        filename: "0010_accounts_any_user_exists.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0010_accounts_any_user_exists.sql"),
      },
      {
        module: "accounts",
        filename: "0011_accounts_invite_link.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0011_accounts_invite_link.sql"),
      },
      {
        module: "accounts",
        filename: "0012_accounts_groups.sql",
        path: path.join(ACCOUNTS_MIGRATIONS_DIR, "0012_accounts_groups.sql"),
      },
    ]);
  });

  it("returns zero migrations, not an error, for a module with no package directory at all", () => {
    expect(() => discoverModuleMigrations("not-a-real-module")).not.toThrow();
    expect(discoverModuleMigrations("not-a-real-module")).toEqual([]);
  });

  it("discovers .sql files sorted by filename, filtering out non-.sql files, when the module's migrations directory exists", () => {
    // existsSync/readdirSync only return the staged result for the *exact*
    // expected absolute path — proving both the REPO_ROOT walk (../../../../)
    // and the "src/adapters/postgres/migrations" path segment are load-bearing,
    // and that the existsSync check's false branch (directory exists) is
    // actually reachable rather than always short-circuiting to [].
    vi.mocked(fsModule.existsSync).mockImplementation((p) => p === TENANCY_MIGRATIONS_DIR);
    vi.mocked(fsModule.readdirSync).mockImplementation(((p: fsModule.PathLike) => {
      if (p !== TENANCY_MIGRATIONS_DIR) {
        throw new Error(`unexpected readdirSync path: ${String(p)}`);
      }
      // Deliberately unsorted, with non-.sql files mixed in.
      return ["002_add_index.sql", "readme.md", "001_create_table.sql", "not-sql.txt"];
    }) as typeof fsModule.readdirSync);

    const result = discoverModuleMigrations("tenancy");

    expect(result).toEqual([
      {
        module: "tenancy",
        filename: "001_create_table.sql",
        path: path.join(TENANCY_MIGRATIONS_DIR, "001_create_table.sql"),
      },
      {
        module: "tenancy",
        filename: "002_add_index.sql",
        path: path.join(TENANCY_MIGRATIONS_DIR, "002_add_index.sql"),
      },
    ]);
  });
});

/** In-memory fake pg client (rule-testing rule 4: fake at the port, not a real DB).
 * `failOn`, when given, makes `query()` throw for any SQL it matches — used
 * to prove `runMigrations`' per-migration BEGIN/COMMIT/ROLLBACK behavior
 * without a real DB connection to actually crash. */
function createFakeClient(options: { failOn?: (sql: string) => boolean } = {}): PgClient & {
  readonly executedSql: string[];
  readonly calls: ReadonlyArray<{ sql: string; params?: unknown[] }>;
} {
  const executedSql: string[] = [];
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const migrationRows = new Set<string>();

  return {
    executedSql,
    calls,
    async query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> {
      executedSql.push(sql);
      calls.push({ sql, params });

      if (options.failOn?.(sql)) {
        throw new Error(`fake client: forced failure for SQL: ${sql}`);
      }

      const normalized = sql.trim().toUpperCase();

      if (normalized.startsWith("SELECT 1 AS APPLIED")) {
        const [moduleName, filename] = params as [string, string];
        const key = `${moduleName}::${filename}`;
        return { rows: (migrationRows.has(key) ? [{ applied: 1 }] : []) as T[] };
      }

      if (normalized.startsWith("INSERT INTO SCHEMA_MIGRATIONS")) {
        const [moduleName, filename] = params as [string, string];
        migrationRows.add(`${moduleName}::${filename}`);
        return { rows: [] as T[] };
      }

      return { rows: [] as T[] };
    },
  };
}

describe("runMigrations", () => {
  it("applies the platform-bootstrap extension DDL ahead of any module migration work", async () => {
    const client = createFakeClient();

    await runMigrations(client);

    expect(client.executedSql[0]).toMatch(/CREATE EXTENSION IF NOT EXISTS vector/);
    expect(client.executedSql[1]).toMatch(/CREATE EXTENSION IF NOT EXISTS age/);
  });

  it("ensures the schema_migrations tracking table exists before touching any module", async () => {
    const client = createFakeClient();

    await runMigrations(client);

    const createTableIndex = client.executedSql.findIndex((sql) =>
      /CREATE TABLE IF NOT EXISTS schema_migrations/i.test(sql),
    );
    expect(createTableIndex).toBeGreaterThanOrEqual(0);
    // after the two platform-bootstrap statements, before any per-module work
    expect(createTableIndex).toBe(2);
  });

  it("completes without error against the current real migration set (tenancy: 2 files, llm-usage: 5 files, identity: 6 files, indexing: 27 files, connectors-runtime: 12 files, connectors-webhook: 4 files, wiki: 8 files, accounts: 12 files, licensing: 2 files, projects: 3 files, conventions: 3 files)", async () => {
    const client = createFakeClient();

    await expect(runMigrations(client)).resolves.toBeUndefined();

    // The two platform-bootstrap statements + the tracking-table DDL (3),
    // then each of the 57 real migration files (tenancy: 2 —
    // 0001_create_tenant.sql + 0002's created_at/id index for
    // PgTenantLister's keyset-paginated reconciliation sweep, llm-usage: 5 —
    // 0001_create_llm_usage_log.sql + 0002_create_llm_pricing.sql +
    // 0003_add_llm_usage_tenant_status_index.sql (Assumption A8,
    // docs/plans/plan-llm-usage-dashboard.md WP1 — covers ListUsageEntries'
    // `status` filter, which idx_llm_usage_tenant_time alone doesn't) +
    // 0004_add_llm_usage_tenant_time_id_index.sql (code-review finding —
    // the SAME `id DESC` tie-break 0003 added for the status-filtered path,
    // now also covering the more common no-status-filter path) +
    // 0005_drop_redundant_llm_usage_tenant_time_index.sql (code-review
    // finding — 0004 made the older idx_llm_usage_tenant_time fully
    // redundant, so this drops it),
    // identity: 4 — 0001_identity_schema.sql + 0002's api_key tenant_id
    // index + 0003's webhook_token/resolve_webhook_token
    // (plan-deliver-webhook-connector.md Phase 1a) + 0004's
    // oauth_client/resolve_oauth_client (plan-oidc-machine-credentials.md
    // Phase 1) — indexing: 18 — Layer
    // 2/plan-phase-5.md added propositions/fact_supersessions, Layer
    // 3/plan-phase-5.md added summaries, Layer 4/plan-phase-5.md added
    // entities/links/communities/graph_tenant_resolution, spec-reconciliation.md
    // added 0012_create_fact_conflicts.sql + 0013's narrowed_fact_id column
    // (2026-08-06 final verification pass), Decision D1
    // (docs/plans/plan-context-intelligence.md WP3) added
    // 0014_add_fact_context_recurrence.sql, Decision D2
    // (docs/plans/plan-context-intelligence.md WP4) added
    // 0015_add_fact_context_components.sql, docs/plans/plan-improve-code-
    // indexing.md Phase 2 added 0016_create_enrichment_layer_config.sql,
    // docs/plans/plan-code-ast-analysis.md Phase 4 added
    // 0017_create_code_resolution_cursor.sql, docs/plans/plan-workstream-d.md
    // Phase 2 added 0018_create_cross_tenant_link_backup.sql —
    // connectors-runtime:
    // 8 (0001_create_connector_sync_state.sql +
    // 0002_add_next_attempt_at.sql, the retry-policy.ts backoff column +
    // 0003_add_consecutive_reschedules.sql, the rate-limited backoff
    // escalation counter + 0004_add_consecutive_error_runs.sql, the
    // chronic-partial-progress quarantine counter +
    // 0005_create_connector_push_inbox.sql, plan-deliver-webhook-connector.md
    // Phase 1b + 0006_create_connector_manifest_reconciliation.sql,
    // plan-webhook-completion.md Phase 3 +
    // 0007_manifest_reconciliation_deleted_count.sql's deleted_count
    // running-total column, fixing a retry-undercount bug in
    // deliver-manifest-reconciliations.ts +
    // 0008_create_connector_document_status.sql, plan-manage-confluence-
    // index.md WP2's per-document sync-outcome tracking table),
    // connectors-webhook: 4 —
    // 0001_webhook_container.sql
    // (plan-deliver-webhook-connector.md Phase 2) + 0002's
    // last_received_at/last_delivered_at/last_error/last_error_at health
    // columns + 0003_webhook_container_signing.sql's
    // signing_secret_ciphertext/signing_header_name/
    // signing_tolerance_seconds columns (plan-webhook-completion.md
    // Phase 2) + 0004_webhook_container_full_sync.sql's
    // full_sync_enabled/last_reconciliation_at/
    // last_reconciliation_deleted_count/last_reconciliation_error columns
    // plus the full_sync_requires_signing CHECK constraint
    // (plan-webhook-completion.md Phase 4), wiki: 5 — Phase
    // 6/plan-phase-6.md §2, tenant_config/page/redirect/
    // structure_change_proposal/structure_observation, plus
    // 0006_create_confluence_export_config.sql (docs/plans/
    // plan-complete-wiki.md Phase 4) and
    // 0007_create_confluence_export_page_map.sql (docs/plans/
    // plan-complete-wiki.md Phase 5) — accounts: 6 —
    // spec-accounts.md's 0001_accounts_schema.sql + 0002's tenant-scoped
    // indexes + 0003's email_in_use pre-check + 0004's
    // resolve_session_with_user + spec-sso.md's
    // 0005_accounts_oidc_config.sql (plan-sso-delivery.md Phase 2) +
    // 0006_accounts_oidc_login.sql (plan-sso-delivery.md Phase 4 —
    // oidc_identity/oidc_login_attempt + nullable password_hash),
    // licensing: 2 —
    // plan-deliver-licensing.md's 0001_create_deployment_state.sql +
    // 0002_create_tenant_state.sql) applying as exactly one alreadyApplied()
    // SELECT + BEGIN + one migration-SQL execution + one recordApplied()
    // INSERT + COMMIT (5 statements each, since 2026-09-07's transaction-
    // safety fix wraps the SQL+ledger-write pair in one transaction — see
    // runMigrations' own header comment).
    // 0004_add_llm_usage_tenant_time_id_index.sql +
    // 0005_drop_redundant_llm_usage_tenant_time_index.sql, both code-review
    // findings — two more than the 51-file/156-statement count this test
    // pinned once 0003_add_llm_usage_tenant_status_index.sql (Assumption
    // A8) landed; identity: 4
    // files — 0004_oauth_client.sql,
    // docs/plans/plan-oidc-machine-credentials.md Phase 1; wiki: 8 files —
    // 0008_create_confluence_export_config_active_tenant_ids_fn.sql, the
    // SECURITY DEFINER function backing
    // ConfluenceExportConfigStore.listActiveTenantIds; indexing: 18 files
    // now — 0018_create_cross_tenant_link_backup.sql,
    // docs/plans/plan-workstream-d.md Phase 2's cross-tenant-leakage audit
    // toolchain's backup table — one more than the 17-file/175-statement
    // count this test pinned once 0017_create_code_resolution_cursor.sql
    // (docs/plans/plan-code-ast-analysis.md Phase 4) landed; indexing: 19
    // files now — 0019_add_chunk_proposition_fts.sql, docs/plans/plan-
    // workstream-3.md Phase 3's chunk/proposition tsvector columns, +5
    // statements: 289 + 5 = 294; indexing: 20 files now —
    // 0020_add_document_ingest_fingerprint.sql, docs/plans/plan-workstream-7.md
    // Phase 3's nullable documents.ingest_fingerprint, +5 statements: 294 + 5 = 299; indexing: 24 files now — 0021/0022/0023, docs/plans/plan-container-indexing-policy.md Phase 1, +15 statements: 299 + 15 = 314; 0024 entity_documents provenance, docs/plans/plan-container-indexing-policy.md Phase 3, +5 statements: 314 + 5 = 319; connectors-runtime: 9 files now — 0009_push_inbox_source_document_index.sql, the push-inbox supersede DELETE's expression index, +5 statements: 319 + 5 = 324; accounts: 7 files now — 0007_accounts_oidc_domain_claim.sql, docs/plans/plan-fix-tenant-sso.md Phase 1, +5 statements; 8 with 0008_accounts_oidc_login_binding.sql, Phase 2, +5 statements; 9 with 0009_accounts_oidc_identity_issuer.sql, Phase 4, +5 statements; 10 with 0010_accounts_any_user_exists.sql, docs/plans/plan-first-run.md Phase 1, +5 statements: 328 + 5 = 333; 11 with 0011_accounts_invite_link.sql, docs/plans/plan-first-run.md Phase 3, +5 statements: 333 + 5 = 338; projects: 1 file — 0001_create_project.sql, docs/plans/plan-project-onboarding.md Phase 2, +5 statements: 338 + 5 = 343; projects: 2 files now — 0002_create_project_source_active_tenant_ids_fn.sql, docs/plans/plan-project-onboarding.md Phase 3, +5 statements: 343 + 5 = 348; projects: 3 files now — 0003_create_github_and_source_secrets.sql, docs/plans/plan-project-onboarding.md Phases 7A-7D, +5 statements: 348 + 5 = 353; conventions: 1 file — 0001_create_convention_run.sql, docs/plans/plan-codebase-conventions.md Phase 2, +5 statements: 353 + 5 = 358; conventions: 2 files now — 0002_convention_run_generation_state.sql, docs/plans/plan-codebase-conventions.md Phase 4, +5 statements: 358 + 5 = 363; conventions: 3 files now — 0003_create_convention_rule.sql, docs/plans/plan-conventions-sourced-rules.md Phase 3, +5 statements: 363 + 5 = 368.)
    // + 5: 0025_chunks_tenant_created_at_idx (feat/home-activity, spec-activity.md), 368 + 5 = 373
    // + 5: connectors-runtime 0010_connector_sync_state_run_counts.sql (spec-connector-health.md diagnostic amendment), 373 + 5 = 378
    // + 5: indexing 0026_documents_catalog_indexes (plan-agent-notes.md Phase 1)
    // + 5: connectors-runtime 0011_push_inbox_scopes.sql (plan-agent-notes.md Phase 1)
    // + 5: identity 0005_agent_key.sql (plan-agent-notes.md Phase 2)
    // + 5: identity 0006_api_key_default_scopes.sql (plan-rag-gaps-2026-12.md Phase 7)
    // + 5: indexing 0027_documents_visibility (plan-agent-memory.md P1-06)
    // + 5: connectors-runtime 0012_push_inbox_visibility.sql (plan-agent-memory.md P1-06)
    // + 5: identity 0007_agent_key_memory_write.sql (plan-agent-memory.md P2-02)
    // + 5: connectors-runtime 0013_push_inbox_shared.sql (plan-agent-memory.md P2-04)
    // + 5: indexing 0028_documents_expires_at (plan-agent-memory.md P3-2)
    // + 5: connectors-runtime 0014_push_inbox_expires_at.sql (plan-agent-memory.md P3-3)
    // + 5: indexing 0029_create_memory_costing_settings (plan-agent-memory.md P4-4)
    // + 5: accounts 0012_accounts_groups (plan-memory-groups.md G1)
    // + 5: indexing 0030_memory_costing_capture_allowed (plan-memory-auto-capture.md Phase 3)
    // + 5: indexing 0031_documents_group_visibility, + 5: connectors-runtime 0015_push_inbox_group_id (plan-memory-groups.md G2)
    // + 5: indexing 0032_memory_costing_reflect (plan-memory-reflect.md Phase 2)
    expect(client.executedSql).toHaveLength(458);
  });

  it("0020 sets a lock_timeout (SET LOCAL) as its first non-comment statement", () => {
    const sql = actualFs.readFileSync(
      path.join(INDEXING_MIGRATIONS_DIR, "0020_add_document_ingest_fingerprint.sql"),
      "utf8",
    );
    const firstStatement = sql
      .split("\n")
      .filter((l) => !l.trim().startsWith("--") && l.trim() !== "")
      .join("\n")
      .trim();
    expect(firstStatement).toMatch(/^SET LOCAL lock_timeout\b/i);
  });

  it("is safe to run twice in a row (idempotent) against the current real migration set", async () => {
    const client = createFakeClient();

    await runMigrations(client);
    await expect(runMigrations(client)).resolves.toBeUndefined();

    // The platform-bootstrap DDL and ensureSchemaMigrationsTable are
    // themselves idempotent and re-run every call (2 + 1 statements each
    // time, 4 total across two runs) plus one alreadyApplied() SELECT per
    // FILE per run — tenancy/ now ships 2 files (0001, 0002), so 2 files * 2
    // runs = 4 total — but each file's actual migration SQL and its
    // recordApplied() INSERT must each execute exactly once across both
    // runs (2 files * 1 = 2 total inserts), proven by the second run's
    // alreadyApplied() check finding both already recorded and skipping via
    // `continue`.
    expect(
      client.executedSql.filter((sql) => /CREATE TABLE IF NOT EXISTS tenancy\.tenant/.test(sql)),
    ).toHaveLength(1);
    expect(
      client.calls.filter(
        (call) =>
          call.sql.trim().toUpperCase().startsWith("INSERT INTO SCHEMA_MIGRATIONS") &&
          Array.isArray(call.params) &&
          call.params[0] === "tenancy",
      ),
    ).toHaveLength(2);
    expect(
      client.calls.filter(
        (call) =>
          call.sql.trim().toUpperCase().startsWith("SELECT 1 AS APPLIED") &&
          Array.isArray(call.params) &&
          call.params[0] === "tenancy",
      ),
    ).toHaveLength(4);
  });
});

describe("runMigrations when a module has migration files", () => {
  const FIRST_FILE = "001_create_tenants.sql";
  const SECOND_FILE = "002_add_column.sql";
  const FIRST_SQL = "CREATE TABLE tenants (id uuid PRIMARY KEY);";
  const SECOND_SQL = "ALTER TABLE tenants ADD COLUMN name TEXT;";

  function stageTenancyMigrations(): void {
    vi.mocked(fsModule.existsSync).mockImplementation((p) => p === TENANCY_MIGRATIONS_DIR);
    vi.mocked(fsModule.readdirSync).mockImplementation(((p: fsModule.PathLike) => {
      if (p !== TENANCY_MIGRATIONS_DIR) {
        throw new Error(`unexpected readdirSync path: ${String(p)}`);
      }
      return [SECOND_FILE, FIRST_FILE];
    }) as typeof fsModule.readdirSync);
    vi.mocked(fsModule.readFileSync).mockImplementation(((
      p: fsModule.PathOrFileDescriptor,
      opts?: unknown,
    ) => {
      const filePath = String(p);
      if (filePath === path.join(TENANCY_MIGRATIONS_DIR, FIRST_FILE)) return FIRST_SQL;
      if (filePath === path.join(TENANCY_MIGRATIONS_DIR, SECOND_FILE)) return SECOND_SQL;
      return actualFs.readFileSync(p as never, opts as never);
    }) as typeof fsModule.readFileSync);
  }

  it("applies each discovered migration's SQL in filename order, tracking it with the exact SQL/params sent to the client", async () => {
    stageTenancyMigrations();
    const client = createFakeClient();

    await runMigrations(client);

    const firstSqlIndex = client.executedSql.indexOf(FIRST_SQL);
    const secondSqlIndex = client.executedSql.indexOf(SECOND_SQL);
    expect(firstSqlIndex).toBeGreaterThan(0);
    expect(secondSqlIndex).toBeGreaterThan(firstSqlIndex);

    // The alreadyApplied() SELECT ahead of the first migration's SQL — exact
    // query template and params, so mutating either can't slip through.
    const selectCall = client.calls.find(
      (call) =>
        call.sql.trim().toUpperCase().startsWith("SELECT 1 AS APPLIED") &&
        Array.isArray(call.params) &&
        call.params[1] === FIRST_FILE,
    );
    expect(selectCall?.sql).toMatch(
      /SELECT 1 AS applied FROM schema_migrations WHERE module = \$1 AND filename = \$2/i,
    );
    expect(selectCall?.params).toEqual(["tenancy", FIRST_FILE]);

    // The recordApplied() INSERT after the first migration's SQL — exact
    // query template (including the ON CONFLICT clause) and params.
    const insertCall = client.calls.find(
      (call) =>
        call.sql.trim().toUpperCase().startsWith("INSERT INTO SCHEMA_MIGRATIONS") &&
        Array.isArray(call.params) &&
        call.params[1] === FIRST_FILE,
    );
    expect(insertCall?.sql).toMatch(
      /INSERT INTO schema_migrations \(module, filename\) VALUES \(\$1, \$2\)/i,
    );
    expect(insertCall?.sql).toMatch(/ON CONFLICT \(module, filename\) DO NOTHING/i);
    expect(insertCall?.params).toEqual(["tenancy", FIRST_FILE]);

    // readFileSync must be called with the "utf-8" encoding, not some other
    // (or empty) encoding argument.
    const readFileCall = vi
      .mocked(fsModule.readFileSync)
      .mock.calls.find(([p]) => String(p) === path.join(TENANCY_MIGRATIONS_DIR, FIRST_FILE));
    expect(readFileCall?.[1]).toBe("utf-8");
  });

  it("does not re-execute a migration's SQL on a second run once it has been recorded as applied", async () => {
    stageTenancyMigrations();
    const client = createFakeClient();

    await runMigrations(client);
    expect(client.executedSql.filter((sql) => sql === FIRST_SQL)).toHaveLength(1);
    expect(client.executedSql.filter((sql) => sql === SECOND_SQL)).toHaveLength(1);

    await runMigrations(client);

    // Still only ever applied once each — the second run's alreadyApplied()
    // check must find them and skip via `continue`, not re-run the SQL.
    expect(client.executedSql.filter((sql) => sql === FIRST_SQL)).toHaveLength(1);
    expect(client.executedSql.filter((sql) => sql === SECOND_SQL)).toHaveLength(1);
  });

  it("wraps each migration's SQL and its ledger record in one BEGIN/COMMIT transaction", async () => {
    stageTenancyMigrations();
    const client = createFakeClient();

    await runMigrations(client);

    const sqlIndex = client.executedSql.indexOf(FIRST_SQL);
    // BEGIN immediately precedes the migration's own SQL; the
    // recordApplied() INSERT immediately follows it; COMMIT immediately
    // follows that — one atomic unit, not three independent statements.
    expect(client.executedSql[sqlIndex - 1]).toBe("BEGIN");
    expect(client.executedSql[sqlIndex + 1]).toMatch(/^INSERT INTO schema_migrations/i);
    expect(client.executedSql[sqlIndex + 2]).toBe("COMMIT");
  });

  it("rolls back and never records the ledger row if a migration's SQL throws", async () => {
    stageTenancyMigrations();
    const client = createFakeClient({ failOn: (sql) => sql === FIRST_SQL });

    await expect(runMigrations(client)).rejects.toThrow(/forced failure/);

    expect(client.executedSql).toContain("ROLLBACK");
    expect(client.executedSql).not.toContain("COMMIT");
    expect(
      client.calls.some(
        (call) =>
          call.sql.trim().toUpperCase().startsWith("INSERT INTO SCHEMA_MIGRATIONS") &&
          Array.isArray(call.params) &&
          call.params[1] === FIRST_FILE,
      ),
    ).toBe(false);
    // The failure aborts the whole run (no try/catch around the outer
    // loops) — the second file is never even attempted this call.
    expect(client.executedSql).not.toContain(SECOND_SQL);
  });

  it("retries a rolled-back migration in full on the next call instead of treating it as done", async () => {
    stageTenancyMigrations();
    let shouldFail = true;
    const client = createFakeClient({ failOn: (sql) => shouldFail && sql === FIRST_SQL });

    await expect(runMigrations(client)).rejects.toThrow(/forced failure/);
    shouldFail = false;
    await expect(runMigrations(client)).resolves.toBeUndefined();

    // FIRST_SQL ran twice (the failed attempt, then the successful retry)
    // but was only ever recorded once, and SECOND_SQL — never reached on
    // the first, aborted call — completes on the retry.
    expect(client.executedSql.filter((sql) => sql === FIRST_SQL)).toHaveLength(2);
    expect(client.executedSql.filter((sql) => sql === SECOND_SQL)).toHaveLength(1);
    expect(
      client.calls.filter(
        (call) =>
          call.sql.trim().toUpperCase().startsWith("INSERT INTO SCHEMA_MIGRATIONS") &&
          Array.isArray(call.params) &&
          call.params[1] === FIRST_FILE,
      ),
    ).toHaveLength(1);
  });
});

describe("runMigrations with an extra (plugin) module", () => {
  const EXTRA = [{ module: "enterprise-sso", migrations: [{ name: "0001_a.sql", sql: "CREATE SCHEMA a;" }, { name: "0002_b.sql", sql: "CREATE TABLE a.b ();" }] }];
  const ledgerInserts = (client: ReturnType<typeof createFakeClient>) => client.calls.filter((c) => c.sql.trim().toUpperCase().startsWith("INSERT INTO SCHEMA_MIGRATIONS")).map((c) => c.params);

  it("applies the plugin's SQL after every open module, in order, recorded under its own ledger module name", async () => {
    const client = createFakeClient();

    await runMigrations(client, EXTRA);

    const sql = client.executedSql;
    expect(sql.indexOf("CREATE SCHEMA a;")).toBeGreaterThan(-1);
    expect(sql.indexOf("CREATE TABLE a.b ();")).toBeGreaterThan(sql.indexOf("CREATE SCHEMA a;"));
    expect(ledgerInserts(client).slice(-2)).toEqual([["enterprise-sso", "0001_a.sql"], ["enterprise-sso", "0002_b.sql"]]);
    // Every real module's own migrations ran before the plugin's first statement.
    const lastOpen = ledgerInserts(client).map((p) => p?.[0] !== "enterprise-sso").lastIndexOf(true);
    expect(lastOpen).toBeLessThan(ledgerInserts(client).length - 2);
  });

  it("applies each plugin migration once, and rolls back without recording one that throws", async () => {
    const client = createFakeClient();
    await runMigrations(client, EXTRA);
    await runMigrations(client, EXTRA);
    expect(client.executedSql.filter((s) => s === "CREATE SCHEMA a;")).toHaveLength(1);

    const failing = createFakeClient({ failOn: (s) => s === "CREATE TABLE a.b ();" });
    await expect(runMigrations(failing, EXTRA)).rejects.toThrow("forced failure");
    expect(failing.executedSql).toContain("ROLLBACK");
    expect(ledgerInserts(failing)).not.toContainEqual(["enterprise-sso", "0002_b.sql"]);
  });

  it("is unchanged with no extra modules", async () => {
    const client = createFakeClient();

    await runMigrations(client, []);

    expect(ledgerInserts(client).some((p) => p?.[0] === "enterprise-sso")).toBe(false);
  });
});

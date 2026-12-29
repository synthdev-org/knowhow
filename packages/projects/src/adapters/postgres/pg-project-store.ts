// Sole reader/writer of `project` and `project_source` (architecture rule 11). Every method runs through
// `withTenantScopedConnection`, so RLS is the second wall behind the explicit `tenant_id` predicates.

import type { TenantResolver } from "@knowhow/tenancy";

import { ProjectNotFoundError, ProjectSourceNotFoundError, ValidationError } from "../../domain/errors.js";
import type { NewProjectSource, ProjectPatch, ProjectPolicyReader, ProjectSourcePatch, ProjectStore } from "../../domain/ports.js";
import type { SealedSecret } from "../../domain/secrets.js";
import type { Project, ProjectPolicy, ProjectSource, ProjectWithSources } from "../../domain/project.js";
import type { PgPoolClient, TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

export interface PgProjectStoreDeps {
  readonly pools: TenantPoolMap;
  readonly tenantResolver: TenantResolver;
}

interface ProjectRow {
  tenant_id: string;
  id: string;
  name: string;
  status: Project["status"];
  llm_enrichment: boolean;
  layer2_enabled: boolean | null;
  layer4_enabled: boolean | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SourceRow {
  tenant_id: string;
  id: string;
  project_id: string;
  source: string;
  container_key: string;
  config: Record<string, unknown>;
  scopes: string[];
  trust_tier: number;
  sensitivity: ProjectSource["sensitivity"];
  status: ProjectSource["status"];
  created_at: Date | string;
  updated_at: Date | string;
}

const iso = (value: Date | string): string => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    status: row.status,
    policy: {
      llmEnrichment: row.llm_enrichment,
      ...(row.layer2_enabled === null ? {} : { layer2Enabled: row.layer2_enabled }),
      ...(row.layer4_enabled === null ? {} : { layer4Enabled: row.layer4_enabled }),
    },
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toSource(row: SourceRow): ProjectSource {
  return {
    id: row.id,
    projectId: row.project_id,
    tenantId: row.tenant_id,
    source: row.source,
    containerKey: row.container_key,
    config: row.config,
    scopes: row.scopes,
    trustTier: row.trust_tier as ProjectSource["trustTier"],
    sensitivity: row.sensitivity,
    status: row.status,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

/** Maps the unique-constraint violations that arbitrate concurrent creates to a clean validation error. */
function translateUniqueViolation(error: unknown): never {
  const e = (error ?? {}) as { code?: string; constraint?: string };
  if (e.code === "23505") {
    if (e.constraint === "uq_project_tenant_name") throw new ValidationError("name", "a project with this name already exists", "duplicate");
    if (e.constraint === "uq_project_source_container") {
      throw new ValidationError("containerKey", "this source is already used by a project", "duplicate");
    }
  }
  throw error;
}

const INSERT_SOURCE_SQL =
  "INSERT INTO project_source (id, tenant_id, project_id, source, container_key, config, scopes, trust_tier, sensitivity) " +
  "VALUES (COALESCE($9::uuid, gen_random_uuid()), $1, $2, $3, $4, $5::jsonb, $6, $7, $8) RETURNING *";

const UPSERT_SECRET_SQL =
  "INSERT INTO project_source_secret (tenant_id, source_id, sealed) VALUES ($1, $2, $3::jsonb) " +
  "ON CONFLICT (tenant_id, source_id) DO UPDATE SET sealed = EXCLUDED.sealed, updated_at = now()";

async function insertSource(client: PgPoolClient, tenantId: string, projectId: string, s: NewProjectSource) {
  const inserted = await insertSourceRow(client, tenantId, projectId, s);
  if (s.sealedSecret) await client.query(UPSERT_SECRET_SQL, [tenantId, inserted.rows[0].id, JSON.stringify(s.sealedSecret)]);
  return inserted;
}

function insertSourceRow(client: PgPoolClient, tenantId: string, projectId: string, s: NewProjectSource) {
  return client.query<SourceRow>(INSERT_SOURCE_SQL, [
    tenantId,
    projectId,
    s.source,
    s.containerKey,
    JSON.stringify(s.config),
    [...s.scopes],
    s.trustTier,
    s.sensitivity,
    s.id ?? null,
  ]);
}

function projectUpdateValues(current: Project, patch: ProjectPatch): unknown[] {
  const policy = patch.policy ?? current.policy;
  return [patch.name ?? current.name, patch.status ?? current.status, ...policyValues(policy)];
}

function policyValues(policy: ProjectPolicy): unknown[] {
  return [policy.llmEnrichment, policy.layer2Enabled ?? null, policy.layer4Enabled ?? null];
}

function sourceUpdateValues(current: ProjectSource, patch: ProjectSourcePatch): unknown[] {
  return [
    JSON.stringify(patch.config ?? current.config),
    [...(patch.scopes ?? current.scopes)],
    ...sourceClassValues(current, patch),
  ];
}

function sourceClassValues(current: ProjectSource, patch: ProjectSourcePatch): unknown[] {
  return [patch.trustTier ?? current.trustTier, patch.sensitivity ?? current.sensitivity, patch.status ?? current.status];
}

export class PgProjectStore implements ProjectStore, ProjectPolicyReader {
  constructor(private readonly deps: PgProjectStoreDeps) {}

  private scoped<T>(tenantId: string, fn: (client: PgPoolClient) => Promise<T>): Promise<T> {
    return withTenantScopedConnection(this.deps.pools, this.deps.tenantResolver, tenantId, fn);
  }

  createProject: ProjectStore["createProject"] = (input) =>
    this.scoped(input.tenantId, async (client) => {
      try {
        const { rows } = await client.query<ProjectRow>(
          "INSERT INTO project (tenant_id, name, llm_enrichment, layer2_enabled, layer4_enabled) VALUES ($1,$2,$3,$4,$5) RETURNING *",
          [input.tenantId, input.name, input.policy.llmEnrichment, input.policy.layer2Enabled ?? null, input.policy.layer4Enabled ?? null],
        );
        const project = toProject(rows[0]);
        const sources: ProjectSource[] = [];
        for (const s of input.sources) {
          sources.push(toSource((await insertSource(client, input.tenantId, project.id, s)).rows[0]));
        }
        return { project, sources };
      } catch (error) {
        return translateUniqueViolation(error);
      }
    });

  updateProject: ProjectStore["updateProject"] = (tenantId, projectId, patch: ProjectPatch) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<ProjectRow>("SELECT * FROM project WHERE tenant_id = $1 AND id = $2 FOR UPDATE", [tenantId, projectId]);
      if (rows.length === 0) throw new ProjectNotFoundError(projectId);
      const current = toProject(rows[0]);
      try {
        const updated = await client.query<ProjectRow>(
          "UPDATE project SET name=$3, status=$4, llm_enrichment=$5, layer2_enabled=$6, layer4_enabled=$7, updated_at=now() " +
            "WHERE tenant_id=$1 AND id=$2 RETURNING *",
          [tenantId, projectId, ...projectUpdateValues(current, patch)],
        );
        return toProject(updated.rows[0]);
      } catch (error) {
        return translateUniqueViolation(error);
      }
    });

  getProject: ProjectStore["getProject"] = (tenantId, projectId) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<ProjectRow>("SELECT * FROM project WHERE tenant_id = $1 AND id = $2", [tenantId, projectId]);
      if (rows.length === 0) return undefined;
      const sources = await client.query<SourceRow>("SELECT * FROM project_source WHERE tenant_id = $1 AND project_id = $2 ORDER BY created_at, id", [tenantId, projectId]);
      return { project: toProject(rows[0]), sources: sources.rows.map(toSource) };
    });

  listProjects: ProjectStore["listProjects"] = (tenantId) =>
    this.scoped(tenantId, async (client) => {
      const projects = await client.query<ProjectRow>("SELECT * FROM project WHERE tenant_id = $1 ORDER BY lower(name), id", [tenantId]);
      const sources = await client.query<SourceRow>("SELECT * FROM project_source WHERE tenant_id = $1 ORDER BY created_at, id", [tenantId]);
      const byProject = new Map<string, ProjectSource[]>();
      for (const row of sources.rows) byProject.set(row.project_id, [...(byProject.get(row.project_id) ?? []), toSource(row)]);
      return projects.rows.map((row): ProjectWithSources => ({ project: toProject(row), sources: byProject.get(row.id) ?? [] }));
    });

  addSource: ProjectStore["addSource"] = (tenantId, projectId, source) =>
    this.scoped(tenantId, async (client) => {
      const exists = await client.query("SELECT 1 FROM project WHERE tenant_id = $1 AND id = $2", [tenantId, projectId]);
      if (exists.rows.length === 0) throw new ProjectNotFoundError(projectId);
      try {
        return toSource((await insertSource(client, tenantId, projectId, source)).rows[0]);
      } catch (error) {
        return translateUniqueViolation(error);
      }
    });

  updateSource: ProjectStore["updateSource"] = (tenantId, projectId, sourceId, patch: ProjectSourcePatch) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<SourceRow>(
        "SELECT * FROM project_source WHERE tenant_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE",
        [tenantId, projectId, sourceId],
      );
      if (rows.length === 0) throw new ProjectSourceNotFoundError(sourceId);
      const current = toSource(rows[0]);
      const updated = await client.query<SourceRow>(
        "UPDATE project_source SET config=$4::jsonb, scopes=$5, trust_tier=$6, sensitivity=$7, status=$8, updated_at=now() " +
          "WHERE tenant_id=$1 AND project_id=$2 AND id=$3 RETURNING *",
        [tenantId, projectId, sourceId, ...sourceUpdateValues(current, patch)],
      );
      if (patch.sealedSecret) await client.query(UPSERT_SECRET_SQL, [tenantId, sourceId, JSON.stringify(patch.sealedSecret)]);
      return toSource(updated.rows[0]);
    });

  getSourceSecret: ProjectStore["getSourceSecret"] = (tenantId, sourceId) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ sealed: SealedSecret }>("SELECT sealed FROM project_source_secret WHERE tenant_id = $1 AND source_id = $2", [tenantId, sourceId]);
      return rows[0]?.sealed;
    });

  sourceIdsWithSecret: ProjectStore["sourceIdsWithSecret"] = (tenantId) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ source_id: string }>("SELECT source_id FROM project_source_secret WHERE tenant_id = $1", [tenantId]);
      return new Set(rows.map((r) => r.source_id));
    });

  removeSource: ProjectStore["removeSource"] = (tenantId, projectId, sourceId) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query(
        "DELETE FROM project_source WHERE tenant_id = $1 AND project_id = $2 AND id = $3 RETURNING id",
        [tenantId, projectId, sourceId],
      );
      if (rows.length === 0) throw new ProjectSourceNotFoundError(sourceId);
    });

  deleteProject: ProjectStore["deleteProject"] = (tenantId, projectId) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query("DELETE FROM project WHERE tenant_id = $1 AND id = $2 RETURNING id", [tenantId, projectId]);
      if (rows.length === 0) throw new ProjectNotFoundError(projectId);
    });

  listContainerKeys: ProjectStore["listContainerKeys"] = (tenantId, source) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ container_key: string }>(
        "SELECT container_key FROM project_source WHERE tenant_id = $1 AND source = $2",
        [tenantId, source],
      );
      return rows.map((r) => r.container_key);
    });

  /** One indexed read on the ingest path (uq_project_source_container); status is deliberately not consulted. */
  policyForContainer: ProjectPolicyReader["policyForContainer"] = (tenantId, source, containerKey) =>
    this.scoped(tenantId, async (client): Promise<ProjectPolicy | null> => {
      const { rows } = await client.query<ProjectRow>(
        "SELECT p.* FROM project_source s JOIN project p ON p.tenant_id = s.tenant_id AND p.id = s.project_id " +
          "WHERE s.tenant_id = $1 AND s.source = $2 AND s.container_key = $3",
        [tenantId, source, containerKey],
      );
      return rows[0] ? toProject(rows[0]).policy : null;
    });

  private llmContainers(tenantId: string, llm: boolean) {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ source: string; container_key: string }>(
        "SELECT s.source, s.container_key FROM project_source s JOIN project p ON p.tenant_id = s.tenant_id AND p.id = s.project_id " +
          "WHERE s.tenant_id = $1 AND p.llm_enrichment = $2",
        [tenantId, llm],
      );
      return rows.map((r) => ({ source: r.source, containerKey: r.container_key }));
    });
  }

  llmOffContainers: ProjectPolicyReader["llmOffContainers"] = (tenantId) => this.llmContainers(tenantId, false);

  llmOnContainers: ProjectPolicyReader["llmOnContainers"] = (tenantId) => this.llmContainers(tenantId, true);

  counts: ProjectStore["counts"] = (tenantId) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ projects: string; sources: string }>(
        "SELECT (SELECT count(*) FROM project WHERE tenant_id = $1) AS projects, (SELECT count(*) FROM project_source WHERE tenant_id = $1) AS sources",
        [tenantId],
      );
      return { projects: Number(rows[0].projects), sources: Number(rows[0].sources) };
    });
}

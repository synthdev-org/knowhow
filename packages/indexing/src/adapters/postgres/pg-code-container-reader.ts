// Postgres `CodeContainerReader` (docs/plans/plan-codebase-conventions.md Phase 1, step A).
// Metadata first, content in bounded batches. File-count and byte caps and the container's path
// exclusions are applied INSIDE the SQL (a cap applied after materialising content bounds nothing).
// The exclusion list is a bound array parameter; nothing is interpolated except the one constant
// metadata key, which is bound too. Same (pools, tenantResolver) constructor as every adapter here.

import type { TenantResolver } from "@knowhow/tenancy";

import type {
  CodeContainerContentBatch,
  CodeContainerMetadata,
  CodeContainerRef,
  CodeContainerScope,
  ContextDefaults,
  Sensitivity,
} from "../../domain/dtos.js";
import { ContainerSensitivityUnavailableError, InvalidCodeContainerReadError } from "../../domain/errors.js";
import { maxSensitivity } from "../../domain/raptor-sensitivity.js";
import type { CodeContainerReader } from "../../domain/ports.js";
import { REINDEX_DEFAULTS_METADATA_KEY } from "../../domain/reindex-defaults.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

export const MAX_READ_FILES = 20_000;
export const MAX_READ_BYTES = 64 * 1024 * 1024;
export const MAX_BATCH_SOURCE_IDS = 500;
export const MAX_EXCLUDE_PATTERNS = 100;
export const MAX_EXCLUDE_PATTERN_LENGTH = 512;
const MAX_SCOPES = 100;
const READ_STATEMENT_TIMEOUT_MS = 15_000;
const KNOWN_SENSITIVITIES: readonly Sensitivity[] = ["public", "internal", "restricted", "confidential"];

// The exclusion regexes are one bound array (`x ~ ANY('{}')` is false, so no patterns excludes nothing).
const CONTAINER_WHERE = `tenant_id = $1 AND source = 'code' AND metadata->>'repo' = $2 AND metadata->>'branch' = $3`;
const isExcluded = (param: number): string => "(COALESCE(metadata->>'path', '') ~ ANY($" + String(param) + "::text[]))";

const SELECT_AGGREGATE_SQL = `
  SELECT count(*)::int AS document_count,
         count(*) FILTER (WHERE NOT excluded)::int AS included_count,
         coalesce(array_agg(DISTINCT sensitivity) FILTER (WHERE sensitivity IS NOT NULL), '{}') AS sensitivities,
         count(*) FILTER (WHERE sensitivity IS NULL)::int AS missing_sensitivity_count,
         max(tier) AS trust_tier
  FROM (
    SELECT ${isExcluded(5)} AS excluded,
           metadata->($4::text)->'contextDefaults'->>'sensitivity' AS sensitivity,
           CASE WHEN jsonb_typeof(metadata->($4::text)->'contextDefaults'->'trustTier') = 'number'
                THEN (metadata->($4::text)->'contextDefaults'->>'trustTier')::numeric END AS tier
    FROM documents WHERE ${CONTAINER_WHERE}
  ) t
`;

const SELECT_SCOPES_SQL = `
  SELECT DISTINCT scope FROM documents d,
    LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(d.metadata->($4::text)->'contextDefaults'->'scopes') = 'array'
           THEN d.metadata->($4::text)->'contextDefaults'->'scopes' ELSE '[]'::jsonb END
    ) AS scope
  WHERE d.tenant_id = $1 AND d.source = 'code' AND d.metadata->>'repo' = $2 AND d.metadata->>'branch' = $3
  ORDER BY scope LIMIT ${MAX_SCOPES}
`;

const SELECT_FILE_METADATA_SQL = `
  SELECT source_id, metadata->>'path' AS path, metadata->>'language' AS language,
         octet_length(content) AS size_bytes,
         COALESCE(ingest_fingerprint, encode(sha256(convert_to(content, 'UTF8')), 'hex')) AS content_hash
  FROM documents
  WHERE ${CONTAINER_WHERE} AND NOT ${isExcluded(4)}
  ORDER BY metadata->>'path', source_id
  LIMIT $5
`;

// Files over the cap are dropped first, so one oversized file cannot starve the batch; then the
// running UTF-8 byte total (ordered by source_id) is cut at the cap.
const SELECT_CONTENT_BATCH_SQL = `
  SELECT source_id, content FROM (
    SELECT source_id, content, sum(octet_length(content)) OVER (ORDER BY source_id) AS running_bytes
    FROM documents
    WHERE ${CONTAINER_WHERE} AND NOT ${isExcluded(4)}
      AND source_id = ANY($5::text[]) AND octet_length(content) <= $6
  ) t
  WHERE running_bytes <= $6
  ORDER BY source_id
`;

const SELECT_CONTAINERS_SQL = `
  SELECT DISTINCT metadata->>'repo' AS repo, metadata->>'branch' AS branch
  FROM documents WHERE tenant_id = $1 AND source = 'code'
`;

interface AggregateRow {
  document_count: number;
  included_count: number;
  sensitivities: Array<string | null>;
  missing_sensitivity_count: number;
  trust_tier: string | number | null;
}

function validateScope(scope: CodeContainerScope): void {
  const patterns = scope.excludePathRegexes;
  if (patterns.length > MAX_EXCLUDE_PATTERNS) {
    throw new InvalidCodeContainerReadError(`more than ${MAX_EXCLUDE_PATTERNS} exclusion patterns`);
  }
  if (patterns.some((pattern) => pattern.length === 0 || pattern.length > MAX_EXCLUDE_PATTERN_LENGTH)) {
    throw new InvalidCodeContainerReadError(`an exclusion pattern is empty or longer than ${MAX_EXCLUDE_PATTERN_LENGTH} characters`);
  }
}

function requireBound(name: string, value: number, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new InvalidCodeContainerReadError(`${name} must be an integer from 1 to ${max}`);
  }
  return value;
}

function toTrustTier(value: AggregateRow["trust_tier"]): 1 | 2 | 3 {
  const tier = Number(value);
  return tier === 1 || tier === 2 || tier === 3 ? tier : 3; // missing/odd tier = least trusted
}

export class PgCodeContainerReader implements CodeContainerReader {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async listContainers(tenantId: string): Promise<CodeContainerRef[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ repo: string | null; branch: string | null }>(SELECT_CONTAINERS_SQL, [tenantId]);
      return rows
        .filter((row): row is { repo: string; branch: string } => row.repo !== null && row.branch !== null)
        .map((row) => ({ repo: row.repo, branch: row.branch }));
    }, { statementTimeoutMs: READ_STATEMENT_TIMEOUT_MS });
  }

  async readMetadata(scope: CodeContainerScope, maxFiles: number): Promise<CodeContainerMetadata> {
    validateScope(scope);
    requireBound("maxFiles", maxFiles, MAX_READ_FILES);
    const base = [scope.tenantId, scope.repo, scope.branch];

    return withTenantScopedConnection(this.pools, this.tenantResolver, scope.tenantId, async (client) => {
      const exclusions = [...scope.excludePathRegexes];
      const { rows: aggregates } = await client.query<AggregateRow>(SELECT_AGGREGATE_SQL, [...base, REINDEX_DEFAULTS_METADATA_KEY, exclusions]);
      const aggregate = aggregates[0];
      if (!aggregate || aggregate.document_count === 0) {
        return { files: [], includedFileCount: 0, truncated: false, contextDefaults: null };
      }

      // Fail closed (R29): a missing or unknown sensitivity is ambiguous, never defaulted.
      const sensitivities = aggregate.sensitivities.filter((value): value is string => value !== null);
      const known = sensitivities.filter((value): value is Sensitivity => (KNOWN_SENSITIVITIES as readonly string[]).includes(value));
      if (aggregate.missing_sensitivity_count > 0 || known.length !== sensitivities.length) {
        throw new ContainerSensitivityUnavailableError(scope.repo, scope.branch);
      }
      const contextDefaults: ContextDefaults = {
        sensitivity: maxSensitivity(known),
        trustTier: toTrustTier(aggregate.trust_tier),
        scopes: [],
      };
      const { rows: scopeRows } = await client.query<{ scope: string }>(SELECT_SCOPES_SQL, [...base, REINDEX_DEFAULTS_METADATA_KEY]);
      contextDefaults.scopes = scopeRows.map((row) => row.scope);

      const { rows } = await client.query<{
        source_id: string;
        path: string | null;
        language: string | null;
        size_bytes: string | number;
        content_hash: string;
      }>(SELECT_FILE_METADATA_SQL, [...base, exclusions, maxFiles]);

      const files = rows.map((row) => ({
        sourceID: row.source_id,
        path: row.path ?? "",
        language: row.language ?? "",
        sizeBytes: Number(row.size_bytes),
        contentHash: row.content_hash,
      }));
      return { files, includedFileCount: aggregate.included_count, truncated: aggregate.included_count > files.length, contextDefaults };
    }, { statementTimeoutMs: READ_STATEMENT_TIMEOUT_MS });
  }

  async readContentBatch(scope: CodeContainerScope, sourceIDs: readonly string[], maxBytes: number): Promise<CodeContainerContentBatch> {
    validateScope(scope);
    requireBound("maxBytes", maxBytes, MAX_READ_BYTES);
    if (sourceIDs.length > MAX_BATCH_SOURCE_IDS) {
      throw new InvalidCodeContainerReadError(`more than ${MAX_BATCH_SOURCE_IDS} source ids in one batch`);
    }
    if (sourceIDs.length === 0) {
      return { files: [], omittedSourceIDs: [] };
    }

    const rows = await withTenantScopedConnection(this.pools, this.tenantResolver, scope.tenantId, async (client) => {
      const result = await client.query<{ source_id: string; content: string }>(SELECT_CONTENT_BATCH_SQL, [
        scope.tenantId,
        scope.repo,
        scope.branch,
        [...scope.excludePathRegexes],
        [...sourceIDs],
        maxBytes,
      ]);
      return result.rows;
    }, { statementTimeoutMs: READ_STATEMENT_TIMEOUT_MS });

    const returned = new Set(rows.map((row) => row.source_id));
    return {
      files: rows.map((row) => ({ sourceID: row.source_id, content: row.content })),
      omittedSourceIDs: [...new Set(sourceIDs)].filter((id) => !returned.has(id)).sort(),
    };
  }
}

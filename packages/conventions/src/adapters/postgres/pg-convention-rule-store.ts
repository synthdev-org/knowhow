// Sole reader/writer of `convention_rule` (architecture rule 11). Every method runs through `withTenantScopedConnection`, so RLS is the second wall
// behind the explicit `tenant_id` predicates. The merge and the decision rules are the pure `planSync` / `planDecision`; this file only does I/O.
import type { TenantResolver } from "@knowhow/tenancy";

import type { ConventionRuleRecord, RuleDecision, RuleSourceClass, RuleStatus, RuleUnit } from "../../domain/dtos.js";
import type { ConventionRuleStore, DecisionResult, RuleListFilter, RuleListPage } from "../../domain/ports.js";
import { planDecision, planSync, type SyncContext } from "../../domain/rules/transitions.js";
import type { PgPoolClient, TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

export interface PgConventionRuleStoreDeps {
  readonly pools: TenantPoolMap;
  readonly tenantResolver: TenantResolver;
}

const MAX_PAGE = 100;
const DEFAULT_PAGE = 50;

interface Row {
  tenant_id: string;
  profile_id: string;
  rule_id: string;
  text: string;
  path: string;
  start_line: number;
  end_line: number;
  source_class: RuleSourceClass;
  unit_kind: ConventionRuleRecord["unitKind"];
  modal: "must" | "should" | null;
  enforcement: ConventionRuleRecord["enforcement"];
  heading_path: string;
  gate_links: ConventionRuleRecord["gateLinks"];
  evidence: ConventionRuleRecord["evidence"];
  also_in: ConventionRuleRecord["alsoIn"];
  status: RuleStatus;
  status_before_stale: "pending" | "approved" | null;
  source_hash: string;
  line_hash: string;
  first_seen_at: Date | string;
  last_verified_at: Date | string;
  decided_by: string | null;
  decided_at: Date | string | null;
}

/** Opaque keyset cursor over (profile_id, rule_id). A malformed one is ignored (first page), never trusted into SQL: it is only ever a bind parameter. */
const encodeCursor = (profileId: string, ruleId: string): string => Buffer.from(JSON.stringify([profileId, ruleId]), "utf8").toString("base64url");
function decodeCursor(cursor: string): [string, string] | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    return Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && typeof v[1] === "string" ? [v[0], v[1]] : null;
  } catch {
    return null;
  }
}

const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

function toRecord(r: Row): ConventionRuleRecord {
  return {
    tenantId: r.tenant_id, profileId: r.profile_id, ruleId: r.rule_id, text: r.text, path: r.path, startLine: r.start_line, endLine: r.end_line,
    sourceClass: r.source_class, unitKind: r.unit_kind, modal: r.modal, enforcement: r.enforcement, headingPath: r.heading_path,
    gateLinks: r.gate_links, evidence: r.evidence, alsoIn: r.also_in, status: r.status, statusBeforeStale: r.status_before_stale,
    sourceHash: r.source_hash, lineHash: r.line_hash, firstSeenAt: iso(r.first_seen_at), lastVerifiedAt: iso(r.last_verified_at),
    decidedBy: r.decided_by, decidedAt: r.decided_at === null ? null : iso(r.decided_at),
  };
}

const UPSERT = `INSERT INTO convention_rule (tenant_id, profile_id, rule_id, text, path, start_line, end_line, source_class, unit_kind, modal, enforcement, heading_path,
    gate_links, evidence, also_in, status, status_before_stale, source_hash, line_hash, first_seen_at, last_verified_at, decided_by, decided_at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16,$17,$18,$19,$20,$21,$22,$23)
  ON CONFLICT (tenant_id, profile_id, rule_id) DO UPDATE SET
    text = EXCLUDED.text, path = EXCLUDED.path, start_line = EXCLUDED.start_line, end_line = EXCLUDED.end_line, source_class = EXCLUDED.source_class,
    unit_kind = EXCLUDED.unit_kind, modal = EXCLUDED.modal, enforcement = EXCLUDED.enforcement, heading_path = EXCLUDED.heading_path,
    gate_links = EXCLUDED.gate_links, evidence = EXCLUDED.evidence, also_in = EXCLUDED.also_in, status = EXCLUDED.status,
    status_before_stale = EXCLUDED.status_before_stale, source_hash = EXCLUDED.source_hash, line_hash = EXCLUDED.line_hash,
    last_verified_at = EXCLUDED.last_verified_at, decided_by = EXCLUDED.decided_by, decided_at = EXCLUDED.decided_at, updated_at = now()`;

const upsert = (client: PgPoolClient, r: ConventionRuleRecord) =>
  client.query(UPSERT, [
    r.tenantId, r.profileId, r.ruleId, r.text, r.path, r.startLine, r.endLine, r.sourceClass, r.unitKind, r.modal, r.enforcement, r.headingPath,
    JSON.stringify(r.gateLinks), JSON.stringify(r.evidence), JSON.stringify(r.alsoIn), r.status, r.statusBeforeStale, r.sourceHash, r.lineHash,
    r.firstSeenAt, r.lastVerifiedAt, r.decidedBy, r.decidedAt,
  ]);

export class PgConventionRuleStore implements ConventionRuleStore {
  constructor(private readonly deps: PgConventionRuleStoreDeps) {}

  private scoped<T>(tenantId: string, fn: (client: PgPoolClient) => Promise<T>): Promise<T> {
    return withTenantScopedConnection(this.deps.pools, this.deps.tenantResolver, tenantId, fn);
  }

  async list(tenantId: string, filter: RuleListFilter, cursor: string | null, limit: number): Promise<RuleListPage> {
    const size = Math.min(MAX_PAGE, Math.max(1, Math.floor(limit || DEFAULT_PAGE)));
    const params: unknown[] = [tenantId];
    const where = ["tenant_id = $1"];
    if (filter.profileId !== undefined) { params.push(filter.profileId); where.push(`profile_id = $${params.length}`); }
    if (filter.status !== undefined) { params.push(filter.status); where.push(`status = $${params.length}`); }
    if (cursor !== null) {
      const c = decodeCursor(cursor);
      if (c !== null) { params.push(c[0], c[1]); where.push(`(profile_id, rule_id) > ($${params.length - 1}, $${params.length})`); }
    }
    params.push(size + 1);
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<Row>(`SELECT * FROM convention_rule WHERE ${where.join(" AND ")} ORDER BY profile_id, rule_id LIMIT $${params.length}`, params);
      const page = rows.slice(0, size);
      const last = page[page.length - 1];
      return { items: page.map(toRecord), nextCursor: rows.length > size && last ? encodeCursor(last.profile_id, last.rule_id) : null };
    });
  }

  async get(tenantId: string, profileId: string, ruleId: string): Promise<ConventionRuleRecord | null> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<Row>("SELECT * FROM convention_rule WHERE tenant_id = $1 AND profile_id = $2 AND rule_id = $3", [tenantId, profileId, ruleId]);
      return rows[0] ? toRecord(rows[0]) : null;
    });
  }

  async sync(tenantId: string, profileId: string, candidates: readonly RuleUnit[], ctx: SyncContext) {
    return this.scoped(tenantId, async (client) => {
      // One lock per profile's rows: two concurrent syncs (scheduler and CLI) serialise instead of interleaving.
      const { rows } = await client.query<Row>("SELECT * FROM convention_rule WHERE tenant_id = $1 AND profile_id = $2 FOR UPDATE", [tenantId, profileId]);
      const plan = planSync(tenantId, profileId, rows.map(toRecord), candidates, ctx);
      for (const r of plan.upserts) await upsert(client, r);
      if (plan.deletes.length > 0) await client.query("DELETE FROM convention_rule WHERE tenant_id = $1 AND profile_id = $2 AND rule_id = ANY($3::text[])", [tenantId, profileId, plan.deletes]);
      return plan.counts;
    });
  }

  async decide(tenantId: string, profileId: string, ruleId: string, decision: RuleDecision, expectedStatus: RuleStatus, userId: string, nowIso: string): Promise<DecisionResult> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<Row>("SELECT * FROM convention_rule WHERE tenant_id = $1 AND profile_id = $2 AND rule_id = $3 FOR UPDATE", [tenantId, profileId, ruleId]);
      if (!rows[0]) return { kind: "not_found" } as const;
      const current = toRecord(rows[0]);
      const plan = planDecision(current.status, decision, expectedStatus);
      if (plan.kind === "noop") return { kind: "ok", rule: current, changed: false, previous: current.status } as const;
      if (plan.kind !== "apply") return { kind: plan.kind, current: current.status } as const;
      const next: ConventionRuleRecord = { ...current, status: plan.next, statusBeforeStale: null, decidedBy: userId, decidedAt: nowIso };
      await upsert(client, next);
      return { kind: "ok", rule: next, changed: true, previous: current.status } as const;
    });
  }

  // A config `comment:`/`message:` is free prose written into a config: a `sentence` is never bulk-approved (review 2026-12-20); only settings and commands are.
  async approvePendingOfClass(tenantId: string, profileId: string, sourceClass: RuleSourceClass, userId: string, nowIso: string): Promise<string[]> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ rule_id: string }>(
        `UPDATE convention_rule SET status = 'approved', decided_by = $4, decided_at = $5, updated_at = now()
         WHERE tenant_id = $1 AND profile_id = $2 AND source_class = $3 AND status = 'pending' AND unit_kind <> 'sentence' RETURNING rule_id`,
        [tenantId, profileId, sourceClass, userId, nowIso],
      );
      return rows.map((r) => r.rule_id).sort();
    });
  }

  async approved(tenantId: string, profileId: string): Promise<ConventionRuleRecord[]> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<Row>("SELECT * FROM convention_rule WHERE tenant_id = $1 AND profile_id = $2 AND status = 'approved' ORDER BY rule_id", [tenantId, profileId]);
      return rows.map(toRecord);
    });
  }

  async deleteProfile(tenantId: string, profileId: string): Promise<number> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query("DELETE FROM convention_rule WHERE tenant_id = $1 AND profile_id = $2 RETURNING rule_id", [tenantId, profileId]);
      return rows.length;
    });
  }
}

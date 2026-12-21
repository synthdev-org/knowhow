// accounts/app's read-model composer for the admin Home "activity" view
// (docs/specs/spec-activity.md). Authorize, then read four independent sources
// with per-source timeout and failure isolation; a failed source yields null
// for its block. A per-tenant single-flight cache bounds load from polling.

import type { GetIndexingActivity } from "@knowhow/indexing";
import type { ListSyncActivity } from "@knowhow/connectors-runtime";
import type { GetUsageSummary } from "@knowhow/llm-usage";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";
import type { ActivityIndexingDto, ActivityLlmDto, ActivityQueriesDto, ActivitySyncDto } from "../adapters/http/contract.js";

export const ACTIVITY_SOURCE_TIMEOUT_MS = 2000;
export const ACTIVITY_CACHE_TTL_MS = 5000;
const ACTIVITY_CACHE_MAX_TENANTS = 1000;
const HOUR_MS = 60 * 60 * 1000;

/** Structural twin of search/'s QueryActivityReader (accounts does not depend on search/). */
export interface QueryActivitySource {
  snapshot(tenantId: string, now: Date): ActivityQueriesDto;
}

export interface GetActivityDeps {
  listSyncActivity: Pick<ListSyncActivity, "execute">;
  queryActivity: QueryActivitySource;
  getIndexingActivity: Pick<GetIndexingActivity, "execute">;
  getUsageSummary: Pick<GetUsageSummary, "execute">;
  clock: { now(): Date };
}

export interface GetActivityInput {
  actingRole: Role;
  tenantId: string;
}

export interface GetActivityResult {
  generatedAt: string;
  syncsInFlight: ActivitySyncDto[] | null;
  queries: ActivityQueriesDto | null;
  indexing: ActivityIndexingDto | null;
  llm: ActivityLlmDto | null;
}

// Local race-against-timeout; accounts does not depend on @knowhow/timeouts.
async function withSourceTimeout<T>(run: () => Promise<T> | T, block: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`activity ${block} timed out after ${ACTIVITY_SOURCE_TIMEOUT_MS}ms`)), ACTIVITY_SOURCE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([Promise.resolve().then(run), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class GetActivity {
  private readonly cache = new Map<string, { at: number; value: Promise<GetActivityResult> }>();

  constructor(private readonly deps: GetActivityDeps) {}

  async execute(input: GetActivityInput): Promise<GetActivityResult> {
    assertCan(defineAbilityFor(input.actingRole), "read", "Activity");
    const nowMs = this.deps.clock.now().getTime();
    const hit = this.cache.get(input.tenantId);
    if (hit && nowMs - hit.at < ACTIVITY_CACHE_TTL_MS) {
      return hit.value;
    }
    const value = this.compute(input.tenantId);
    this.cache.delete(input.tenantId);
    this.cache.set(input.tenantId, { at: nowMs, value });
    if (this.cache.size > ACTIVITY_CACHE_MAX_TENANTS) {
      this.cache.delete(this.cache.keys().next().value as string);
    }
    return value;
  }

  private async compute(tenantId: string): Promise<GetActivityResult> {
    const now = this.deps.clock.now();
    const [syncs, queries, indexing, llm] = await Promise.allSettled([
      withSourceTimeout(() => this.deps.listSyncActivity.execute(tenantId, now), "syncs"),
      withSourceTimeout(() => this.deps.queryActivity.snapshot(tenantId, now), "queries"),
      withSourceTimeout(() => this.deps.getIndexingActivity.execute(tenantId, now), "indexing"),
      withSourceTimeout(
        () => this.deps.getUsageSummary.execute(tenantId, { from: new Date(now.getTime() - HOUR_MS).toISOString(), to: now.toISOString(), groupBy: "provider" }),
        "llm",
      ),
    ]);
    const unwrap = <T>(r: PromiseSettledResult<T>, block: string): T | null => {
      if (r.status === "fulfilled") {
        return r.value;
      }
      // eslint-disable-next-line no-console
      console.error("accounts: activity block failed", { tenantId, block, error: r.reason });
      return null;
    };
    const syncRows = unwrap(syncs, "syncs");
    const queryRow = unwrap(queries, "queries");
    const indexRow = unwrap(indexing, "indexing");
    const llmRows = unwrap(llm, "llm");
    return {
      generatedAt: now.toISOString(),
      syncsInFlight: syncRows && syncRows.map((s) => ({ ...s })),
      queries: queryRow && { ...queryRow },
      indexing: indexRow && { chunksLastHour: indexRow.chunksLastHour, chunksLast24h: indexRow.chunksLast24h },
      llm: llmRows && {
        callsLastHour: llmRows.reduce((n, r) => n + r.callCount, 0),
        totalTokensLastHour: llmRows.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0),
        costLastHour: llmRows.some((r) => r.costUsd === null) ? null : llmRows.reduce((n, r) => n + (r.costUsd ?? 0), 0),
      },
    };
  }
}

// lexlegis law LS4 (stateful property test, DATABASE-BACKED), plan-rag-gaps-2026-12.md Phase 7 (B4, credential default scope).
// Guards: docs/specs/spec-identity.md amendment 2026-12-25 (`Principal.scopes` population, kill switch),
// docs/specs/spec-search.md amendment 2026-12-25; packages/identity/src/app/api-key-resolver.ts,
// adapters/postgres/pg-api-key-issuer.ts, migrations/0006_api_key_default_scopes.sql,
// packages/mcp-server/src/domain/query-context.ts (buildQueryContext), packages/accounts/src/app/issue-api-key.ts.
// Invariants: INV-S8, INV-S9, INV-S11, INV-X3.
//
// Model: REAL IssueAccountApiKey (CASL roles), PgApiKeyIssuer, PgApiKeyStore, PgApiKeyRevoker, ApiKeyResolver (two instances, switch on
// and off), buildQueryContext and Search over the dedicated test database inside the lexlegis pg transaction (rule-testing rule 10),
// across TWO tenants. The only fake is the IndexQuery port (laws/support/scope-search-world.ts): it records every candidate request
// with the candidates it returned, filters by tag and honours strict scope before the limit.
// Asserted, exactly: (1) a member cannot issue a default (ForbiddenError, nothing stored); (2) write-time validation: defaults of `[]`,
// 21 entries, a 101-character tag, a blank tag and a control-character tag are rejected with InvalidDefaultScopesError and no key row
// is written (a padded tag is accepted and stored trimmed; `note:_` is accepted as is, it matches nothing); (3) the principal's tenant
// and access level equal the issuance whatever the default, and a revoked key never resolves nor applies its default; (4) the effective
// scopes are the explicit ones when the request names any (even `[]`), else the default while the switch is on, else none, never merged
// (S8, X3), also after the project/corpus tags are edited (a default is a snapshot); (5) S9, non-strict: a key with a default and a key
// without send the SAME candidate request and are offered the SAME candidates (the retrieval pool), and their pages are identical
// whenever their effective scopes are identical; strict with explicit scopes: the twin check is full equality (requests and hits);
// (6) strict with empty effective scopes is rejected (S11), never answered unscoped; (7) the applied-default counter rises exactly
// when a default is applied.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { expect, it } from "vitest";

import { IssueAccountApiKey } from "../../packages/accounts/src/app/issue-api-key.ts";
import { PgApiKeyIssuer } from "../../packages/identity/src/adapters/postgres/pg-api-key-issuer.ts";
import { PgApiKeyRevoker } from "../../packages/identity/src/adapters/postgres/pg-api-key-revoker.ts";
import { PgApiKeyStore } from "../../packages/identity/src/adapters/postgres/pg-api-key-store.ts";
import { ApiKeyResolver } from "../../packages/identity/src/app/api-key-resolver.ts";
import { buildQueryContext } from "../../packages/mcp-server/src/domain/query-context.ts";
import { StrictScopeError } from "../../packages/search/src/app/errors.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { CALLER_TAGS, fromMask, maskMax, QUERY, makeSearch, type Doc } from "../support/scope-search-world.ts";
import { ensureSchemas, insertTenant, muteIdentityRoleWarning, openTx, splitControlStatements, testDatabaseGate } from "./db-support.ts";

type Level = "public" | "internal" | "restricted" | "confidential";
const LEVELS: Level[] = ["public", "internal", "restricted", "confidential"];
const TAGS = ["project:a", "project:b", "group:g", "global", "note:r", "note:_"];
interface Key { id: string; token: string; tenant: number; level: Level; defaults: string[] | null; revoked: boolean }
const BAD_DEFAULTS: unknown[][] = [[], Array.from({ length: 21 }, (_, i) => `project:p${i}`), [`project:${"x".repeat(93)}`], ["  "], ["project:\u0000a"]];
const ids = (r: { results: { ref: { id: string } }[] }) => r.results.map((x) => x.ref.id);

const CORPUS: Doc[] = ["project:a", "project:b", "group:g", "global", "note:r", "project:zz"].map((tag, i) => ({ id: `d${i}`, base: 0.9 - i / 20, scopes: [tag] }));

class CredentialDefaultScopesLaw extends Law {
  tx?: Tx;
  restoreWarn?: () => void;
  tenants: string[] = [];
  corpus: Doc[] = CORPUS.map((d) => ({ ...d }));
  revoker!: PgApiKeyRevoker;
  pool!: any;
  keys: Key[] = [];
  switchOn = true;
  appliedExpected = 0;
  appliedActual = 0;
  problems: string[] = [];
  issue!: IssueAccountApiKey;
  resolverOn!: ApiKeyResolver;
  resolverOff!: ApiKeyResolver;
  requests: string[] = [];

  override async beforeRun() {
    this.restoreWarn = muteIdentityRoleWarning();
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    await ensureSchemas(pool);
    this.pool = pool;
    this.tenants = [randomUUID(), randomUUID()];
    await insertTenant(pool, this.tenants[0]!, "ls4-0");
    await insertTenant(pool, this.tenants[1]!, "ls4-1");
    this.corpus = CORPUS.map((d) => ({ ...d }));
    this.revoker = new PgApiKeyRevoker(pool);
    const tenantResolver = new PgTenantResolver(pool);
    const store = new PgApiKeyStore(splitControlStatements(pool));
    const counter = { add: () => void this.appliedActual++ };
    this.issue = new IssueAccountApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) });
    this.resolverOn = new ApiKeyResolver(store, tenantResolver, { defaultScopesEnabled: true, defaultScopesApplied: counter });
    this.resolverOff = new ApiKeyResolver(store, tenantResolver, { defaultScopesEnabled: false, defaultScopesApplied: counter });
    this.keys = [];
    this.switchOn = true;
    this.appliedExpected = 0;
    this.appliedActual = 0;
    this.problems = [];
  }

  override async afterRun() {
    this.restoreWarn?.();
    await this.tx?.rollback();
  }

  override runs() { return 120; }
  override maxActions() { return 20; }

  given() {}

  /** A Search over the (editable) corpus whose requests and returned candidates land in `log`. */
  private searcher(log: string[]) {
    return makeSearch(() => this.corpus, { scopeFeaturesEnabled: true }, undefined, undefined, (req, picked) => void log.push(JSON.stringify({ req, picked })));
  }

  actions() {
    return [
      action("issue", { admin: Gen.bool(), t: Gen.int(0, 1), level: Gen.choice(LEVELS), withDefault: Gen.bool(), mask: Gen.int(1, maskMax(TAGS)), pad: Gen.int(0, 3) }, async ({ admin, t, level, withDefault, mask, pad }) => {
        const defaults = withDefault ? fromMask(TAGS, mask) : null;
        // pad === 0: surround the first tag with whitespace; the issuer must store it trimmed.
        const sent = defaults && pad === 0 ? [` ${defaults[0]!} `, ...defaults.slice(1)] : defaults;
        try {
          const k = await this.issue.execute({
            actingRole: admin ? "admin" : "member", tenantId: this.tenants[t]!, accessLevel: level, subject: `s${this.keys.length}`, ...(sent ? { defaultScopes: sent } : {}),
          });
          if (!admin) this.problems.push("a member issued a key (with or without a default)");
          else this.keys.push({ id: k.id, token: k.token, tenant: t, level, defaults, revoked: false });
        } catch (e) {
          if (admin || (e as Error).name !== "ForbiddenError") this.problems.push(`issue(${admin ? "admin" : "member"}) failed: ${String(e)}`);
        }
      }).when(() => this.keys.length < 7),

      // Write-time validation: a malformed default is refused AND nothing is stored (the key count is unchanged).
      action("issueMalformedDefault", { which: Gen.int(0, BAD_DEFAULTS.length - 1), t: Gen.int(0, 1) }, async ({ which, t }) => {
        const count = async () => Number((await this.pool.query("SELECT count(*)::int AS n FROM identity.api_key WHERE tenant_id = $1", [this.tenants[t]])).rows[0].n);
        const before = await count();
        try {
          await this.issue.execute({ actingRole: "admin", tenantId: this.tenants[t]!, accessLevel: "internal", subject: "bad", defaultScopes: BAD_DEFAULTS[which] as string[] });
          this.problems.push(`a malformed default ${JSON.stringify(BAD_DEFAULTS[which]).slice(0, 50)} was accepted`);
        } catch (e) {
          if ((e as Error).name !== "InvalidDefaultScopesError") this.problems.push(`malformed default threw ${String(e)}`);
        }
        if ((await count()) !== before) this.problems.push(`a rejected malformed default (#${which}) still wrote a key row`);
      }),

      action("revoke", { pick: Gen.int(0, 9) }, async ({ pick }) => {
        const live = this.keys.filter((k) => !k.revoked);
        const key = live[pick % Math.max(live.length, 1)];
        if (!key) return;
        await this.revoker.revoke({ tenantId: this.tenants[key.tenant]!, keyId: key.id });
        key.revoked = true;
      }),

      // The project tags a default was copied from change later: a default is a snapshot, so no key's effective scopes move.
      action("editTags", { doc: Gen.int(0, CORPUS.length - 1), to: Gen.choice(["project:a", "project:b", "group:g", "global", "project:zz"]) }, ({ doc, to }) => void (this.corpus[doc]!.scopes = [to])),

      action("setSwitch", { on: Gen.bool() }, ({ on }) => void (this.switchOn = on)),

      // explicit: 0 none, 1 empty list, 2 tags; strict: opt-in scope_mode.
      action("search", { pick: Gen.int(0, 5), explicit: Gen.int(0, 2), mask: Gen.int(1, maskMax(CALLER_TAGS)), strict: Gen.bool() }, async ({ pick, explicit, mask, strict }) => {
        const key = this.keys[pick % Math.max(this.keys.length, 1)];
        if (!key) return;
        const resolver = this.switchOn ? this.resolverOn : this.resolverOff;
        const before = this.appliedActual;
        const resolved = await resolver.resolve({ kind: "api_key", token: key.token });
        if (key.revoked) {
          if (resolved.ok) this.problems.push("a revoked key resolved");
          if (this.appliedActual !== before) this.problems.push("a revoked key's default was applied");
          return;
        }
        if (!resolved.ok) return void this.problems.push(`resolve failed: ${resolved.reason}`);
        const principal = resolved.principal;
        const applies = this.switchOn && key.defaults !== null;
        if (applies) this.appliedExpected++;
        if (this.appliedActual - before !== (applies ? 1 : 0)) this.problems.push("applied-default counter did not match the resolution");
        if (principal.tenantId !== this.tenants[key.tenant] || principal.accessLevel !== key.level) this.problems.push("a default changed the principal's tenant or access level (S9)");
        if (JSON.stringify(principal.scopes ?? null) !== JSON.stringify(applies ? key.defaults : null)) this.problems.push(`Principal.scopes ${JSON.stringify(principal.scopes)} != ${JSON.stringify(applies ? key.defaults : null)}`);

        const explicitScopes = explicit === 0 ? undefined : explicit === 1 ? [] : fromMask(CALLER_TAGS, mask);
        const wire = { as_of: "2026-07-24T00:00:00Z", ...(explicitScopes !== undefined ? { scopes: explicitScopes } : {}), ...(strict ? { scope_mode: "strict" as const } : {}) };
        const effective = explicitScopes ?? (applies ? key.defaults! : undefined); // S8: replaces, never merges; X3: off = no default
        const log: string[] = [];
        const search = this.searcher(log);
        let out;
        try {
          const ctx = buildQueryContext({ tenantId: principal.tenantId, accessLevel: principal.accessLevel, ...(principal.scopes ? { scopes: principal.scopes } : {}) }, wire);
          if (JSON.stringify(ctx.scopes ?? null) !== JSON.stringify(effective ?? null)) this.problems.push(`effective scopes ${JSON.stringify(ctx.scopes)} != ${JSON.stringify(effective)}`);
          out = await search.execute(QUERY, ctx, { limit: 3 });
        } catch (e) {
          const rejectedOk = strict && (effective === undefined || effective.length === 0) && (e instanceof StrictScopeError || (e as Error).name === "McpToolError" || /INVALID_ARGUMENT|scopes/i.test((e as Error).message));
          if (!rejectedOk) this.problems.push(`search threw ${String(e)} (strict=${strict}, effective=${JSON.stringify(effective)})`);
          return;
        }
        if (strict && (effective === undefined || effective.length === 0)) this.problems.push("strict with empty effective scopes was answered unscoped (S11)");

        // S9: a key with NO default (same tenant, level and wire) sends the same candidate request and is offered the same candidates.
        // In non-strict mode ranking may legitimately differ (the default feeds ranking); pages are compared when effective scopes agree.
        const twinLog: string[] = [];
        let twinOut;
        try {
          twinOut = await this.searcher(twinLog).execute(QUERY, buildQueryContext({ tenantId: principal.tenantId, accessLevel: key.level }, wire), { limit: 3 });
        } catch (e) {
          if (explicitScopes !== undefined && explicitScopes.length > 0) this.problems.push(`the default-less twin threw ${String(e)} for explicit scopes`);
          return;
        }
        if (JSON.stringify(log) !== JSON.stringify(twinLog)) this.problems.push(`a default changed the candidate request or the candidates offered (S9): ${log.join("").slice(0, 120)} vs ${twinLog.join("").slice(0, 120)}`);
        const sameEffective = JSON.stringify(effective ?? null) === JSON.stringify(explicitScopes ?? null);
        if (sameEffective && JSON.stringify(ids(out)) !== JSON.stringify(ids(twinOut))) this.problems.push(`same effective scopes, different hits: ${ids(out)} vs ${ids(twinOut)}`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
    c.verify(this.appliedActual === this.appliedExpected, "applied-default counter drifted from the model");
  }
}

const gate = testDatabaseGate();
// Convention (every DB law in laws/db/): a non-test database registers a visible skipped test, and `just test-laws` always sets POSTGRES_DB=knowhow_test.
if (gate.ok) {
  lawTest(() => new CredentialDefaultScopesLaw());
} else {
  it.skip(`credential_default_scopes law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {
    expect(gate.reason).toBeTruthy();
  });
}

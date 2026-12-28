// Unit coverage for the canonical, copy-once RLS DDL template itself
// (rls-template.ts's own doc comment; docs/rules/rule-testing.md rule 1 —
// new logic requires a unit test in the same change, no exception for
// "small" functions). The adapters that reuse this template (llm-usage/,
// identity/, etc.) each assert their migration's DDL matches this output
// via `toContain`, and rls-isolation.integration.test.ts proves the DDL
// behaves correctly against real Postgres — but neither of those exercises
// the *exact* text this function emits: `toContain` only proves a substring
// relationship (would still pass with lines missing or reordered elsewhere
// in the migration file), and running the DDL against a non-owner role
// (as the integration suite must, to observe RLS at all) never observes
// whether `FORCE ROW LEVEL SECURITY` was actually part of the statement,
// since FORCE only changes behavior for the table *owner*. This file is the
// one place that pins the literal, line-by-line string contract.

import { describe, expect, it } from "vitest";

import {
  tenantIsolationRlsDdl,
  TENANT_ISOLATION_POLICY_NAME,
  SET_LOCAL_SUBJECT_SQL,
} from "./rls-template.js";

describe("tenantIsolationRlsDdl", () => {
  it("emits the exact four-statement DDL, newline-joined, for a schema-qualified table", () => {
    const ddl = tenantIsolationRlsDdl("llm_usage.llm_usage_log");

    expect(ddl).toBe(
      [
        "ALTER TABLE llm_usage.llm_usage_log ENABLE ROW LEVEL SECURITY;",
        "ALTER TABLE llm_usage.llm_usage_log FORCE ROW LEVEL SECURITY;",
        "CREATE POLICY tenant_isolation ON llm_usage.llm_usage_log",
        "  USING (tenant_id = current_setting('app.tenant_id')::uuid);",
      ].join("\n"),
    );
  });

  it("includes FORCE ROW LEVEL SECURITY, not just ENABLE — FORCE is what closes the table-owner bypass", () => {
    const ddl = tenantIsolationRlsDdl("identity.api_key");

    expect(ddl).toContain("ALTER TABLE identity.api_key FORCE ROW LEVEL SECURITY;");
  });

  it("joins the four DDL lines with real newlines, not concatenated with no separator", () => {
    const ddl = tenantIsolationRlsDdl("wiki.page");

    // Each ALTER/CREATE POLICY statement must land on its own line: a
    // mutant that drops the "\n" join separator would concatenate every
    // statement onto one line, which this line count (and each expected
    // line boundary) catches even though the concatenated text still
    // happens to be valid multi-statement SQL when executed directly.
    const lines = ddl.split("\n");

    expect(lines).toEqual([
      "ALTER TABLE wiki.page ENABLE ROW LEVEL SECURITY;",
      "ALTER TABLE wiki.page FORCE ROW LEVEL SECURITY;",
      "CREATE POLICY tenant_isolation ON wiki.page",
      "  USING (tenant_id = current_setting('app.tenant_id')::uuid);",
    ]);
  });

  it("uses the exported TENANT_ISOLATION_POLICY_NAME constant as the policy name in the CREATE POLICY statement", () => {
    const ddl = tenantIsolationRlsDdl("connectors.sync_state");

    expect(ddl).toContain(`CREATE POLICY ${TENANT_ISOLATION_POLICY_NAME} ON connectors.sync_state`);
  });
});

describe("SET_LOCAL_SUBJECT_SQL", () => {
  it("is the transaction-local parameterized set_config, byte-pinned", () => {
    expect(SET_LOCAL_SUBJECT_SQL).toBe("SELECT set_config('app.subject', $1, true)");
  });
});

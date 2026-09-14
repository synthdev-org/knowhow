// Unit tests for tools/migrate-oidc-to-tier1-sso.ts's pure/config-loading logic
// (docs/rules/rule-testing.md rule 1 — "new logic requires a unit test in the same change";
// rule 7's own real-Postgres distinguisher is why migrateTenant/reconcileTenant/runMigration
// themselves are covered by the sibling *.integration.test.ts file instead — nothing here talks
// to a database, matching the pyramid's "unit tests are the default and the majority" shape).

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  canonicalizeValue,
  hashRows,
  loadDestConnectionConfigFromEnv,
  loadKeyFromEnv,
  loadKeysFromEnv,
  loadOperatorFromEnv,
  loadSourceConnectionConfigFromEnv,
  parseArgs,
  safeErrorMessage,
} from "./migrate-oidc-to-tier1-sso.js";

describe("parseArgs", () => {
  it("collects one or more --tenant flags", () => {
    const args = parseArgs(["--tenant", "aaa", "--tenant", "bbb"]);
    expect(args).toEqual({ tenantIds: ["aaa", "bbb"], reconcileOnly: false });
  });

  it("de-duplicates repeated --tenant values", () => {
    const args = parseArgs(["--tenant", "aaa", "--tenant", "aaa"]);
    expect(args.tenantIds).toEqual(["aaa"]);
  });

  it("reads newline-delimited tenant ids from --tenants-file, skipping blank lines", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "migrate-oidc-tenants-"));
    const filePath = path.join(dir, "tenants.txt");
    writeFileSync(filePath, "aaa\n\nbbb\r\nccc\n");

    try {
      const args = parseArgs(["--tenants-file", filePath]);
      expect(args.tenantIds).toEqual(["aaa", "bbb", "ccc"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sets reconcileOnly when --reconcile-only is passed", () => {
    const args = parseArgs(["--tenant", "aaa", "--reconcile-only"]);
    expect(args.reconcileOnly).toBe(true);
  });

  it("throws when no tenant is supplied at all (this script never auto-discovers tenants)", () => {
    expect(() => parseArgs([])).toThrow(/At least one tenant is required/);
  });

  it("throws a clear error when --tenant is the last argument with no value", () => {
    expect(() => parseArgs(["--tenant"])).toThrow(/--tenant requires a UUID argument/);
  });

  it("throws a clear error when --tenants-file is the last argument with no value", () => {
    expect(() => parseArgs(["--tenants-file"])).toThrow(/--tenants-file requires a path argument/);
  });

  it("rejects an unrecognized argument rather than silently ignoring it", () => {
    expect(() => parseArgs(["--bogus"])).toThrow(/Unrecognized argument: --bogus/);
  });
});

describe("loadKeyFromEnv / loadKeysFromEnv", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("decodes a valid 32-byte base64 key", () => {
    const key = randomBytes(32);
    vi.stubEnv("SOME_KEY_VAR", key.toString("base64"));

    expect(loadKeyFromEnv("SOME_KEY_VAR")).toEqual(key);
  });

  it("throws when the env var is missing", () => {
    vi.stubEnv("SOME_KEY_VAR", undefined);
    expect(() => loadKeyFromEnv("SOME_KEY_VAR")).toThrow(/SOME_KEY_VAR is required/);
  });

  it("throws when the decoded key is not exactly 32 bytes", () => {
    vi.stubEnv("SOME_KEY_VAR", randomBytes(16).toString("base64"));
    expect(() => loadKeyFromEnv("SOME_KEY_VAR")).toThrow(/must decode .* to exactly 32 bytes, got 16/);
  });

  it("loadKeysFromEnv reads both ACCOUNTS_OIDC_ENCRYPTION_KEY and TIER1_PLUGIN_OIDC_ENCRYPTION_KEY", () => {
    const sourceKey = randomBytes(32);
    const destKey = randomBytes(32);
    vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", sourceKey.toString("base64"));
    vi.stubEnv("TIER1_PLUGIN_OIDC_ENCRYPTION_KEY", destKey.toString("base64"));

    expect(loadKeysFromEnv()).toEqual({ sourceKey, destKey });
  });
});

describe("loadSourceConnectionConfigFromEnv / loadDestConnectionConfigFromEnv", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads the TIER1_MIGRATION_SOURCE_PG_* namespace, defaulting host/port", () => {
    vi.stubEnv("TIER1_MIGRATION_SOURCE_PG_DATABASE", "knowhow_test");
    vi.stubEnv("TIER1_MIGRATION_SOURCE_PG_USER", "reader_login");
    vi.stubEnv("TIER1_MIGRATION_SOURCE_PG_PASSWORD", "pw");

    expect(loadSourceConnectionConfigFromEnv()).toEqual({
      host: "localhost",
      port: 5432,
      database: "knowhow_test",
      user: "reader_login",
      password: "pw",
    });
  });

  it("reads the TIER1_MIGRATION_DEST_PG_* namespace independently of the source namespace", () => {
    vi.stubEnv("TIER1_MIGRATION_DEST_PG_HOST", "dest.example.com");
    vi.stubEnv("TIER1_MIGRATION_DEST_PG_PORT", "6543");
    vi.stubEnv("TIER1_MIGRATION_DEST_PG_DATABASE", "knowhow_test");
    vi.stubEnv("TIER1_MIGRATION_DEST_PG_USER", "writer_login");

    expect(loadDestConnectionConfigFromEnv()).toEqual({
      host: "dest.example.com",
      port: 6543,
      database: "knowhow_test",
      user: "writer_login",
      password: undefined,
    });
  });

  it("throws when TIER1_MIGRATION_SOURCE_PG_DATABASE is missing", () => {
    vi.stubEnv("TIER1_MIGRATION_SOURCE_PG_USER", "reader_login");
    expect(() => loadSourceConnectionConfigFromEnv()).toThrow(/TIER1_MIGRATION_SOURCE_PG_DATABASE is required/);
  });

  it("throws when TIER1_MIGRATION_DEST_PG_USER is missing", () => {
    vi.stubEnv("TIER1_MIGRATION_DEST_PG_DATABASE", "knowhow_test");
    expect(() => loadDestConnectionConfigFromEnv()).toThrow(/TIER1_MIGRATION_DEST_PG_USER is required/);
  });
});

describe("loadOperatorFromEnv", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns TIER1_MIGRATION_OPERATOR when set", () => {
    vi.stubEnv("TIER1_MIGRATION_OPERATOR", "andy.beak");
    expect(loadOperatorFromEnv()).toBe("andy.beak");
  });

  it("throws when missing — never silently falls back to an OS username", () => {
    vi.stubEnv("TIER1_MIGRATION_OPERATOR", undefined);
    expect(() => loadOperatorFromEnv()).toThrow(/TIER1_MIGRATION_OPERATOR is required/);
  });
});

describe("safeErrorMessage", () => {
  it("returns an Error's message", () => {
    expect(safeErrorMessage(new Error("boom"))).toBe("boom");
  });

  it("stringifies a non-Error value", () => {
    expect(safeErrorMessage("plain string")).toBe("plain string");
    expect(safeErrorMessage(42)).toBe("42");
  });
});

describe("canonicalizeValue", () => {
  it("converts a Date to its ISO string", () => {
    const date = new Date("2026-01-01T00:00:00.000Z");
    expect(canonicalizeValue(date)).toBe("2026-01-01T00:00:00.000Z");
  });

  it("converts a Buffer to hex", () => {
    expect(canonicalizeValue(Buffer.from("hello"))).toBe(Buffer.from("hello").toString("hex"));
  });

  it("passes through primitives unchanged", () => {
    expect(canonicalizeValue("abc")).toBe("abc");
    expect(canonicalizeValue(42)).toBe(42);
    expect(canonicalizeValue(true)).toBe(true);
    expect(canonicalizeValue(null)).toBeNull();
  });
});

describe("hashRows", () => {
  it("is identical for two structurally-identical row sets", () => {
    const rowsA = [{ id: "1", created_at: new Date("2026-01-01T00:00:00Z") }];
    const rowsB = [{ id: "1", created_at: new Date("2026-01-01T00:00:00Z") }];
    expect(hashRows(rowsA)).toBe(hashRows(rowsB));
  });

  it("differs when a field value differs", () => {
    const rowsA = [{ id: "1", issuer: "https://a.example.com" }];
    const rowsB = [{ id: "1", issuer: "https://b.example.com" }];
    expect(hashRows(rowsA)).not.toBe(hashRows(rowsB));
  });

  it("differs when row count differs", () => {
    const rowsA = [{ id: "1" }];
    const rowsB = [{ id: "1" }, { id: "2" }];
    expect(hashRows(rowsA)).not.toBe(hashRows(rowsB));
  });

  it("is empty-input stable (two empty row sets hash identically)", () => {
    expect(hashRows([])).toBe(hashRows([]));
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import setup from "./assert-safe-test-postgres.js";

describe("test database guard", () => {
  afterEach(() => vi.unstubAllEnvs());

  function guard(database: string | undefined, host: string | null = "localhost") {
    vi.stubEnv("POSTGRES_DB", database);
    vi.stubEnv("POSTGRES_HOST", host ?? undefined);
    vi.stubEnv("POSTGRES_USER", undefined);
    return () => setup();
  }

  it.each(["knowhow_test", "knowhow_ci", "knowhow_test_main_0a1b", "test"])("accepts %s", (name) => {
    expect(guard(name)).not.toThrow();
  });

  it.each(["knowhow", "knowhow_prod", "postgres", "latest", "precious", "", undefined])("refuses %s", (name) => {
    expect(guard(name)).toThrow(/REFUSING TO RUN/);
  });

  it("lets a run with no connection settings at all through", () => {
    expect(guard(undefined, null)).not.toThrow();
  });
});

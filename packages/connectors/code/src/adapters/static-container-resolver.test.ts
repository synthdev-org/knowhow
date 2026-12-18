import { describe, expect, it } from "vitest";

import { ConnectorError } from "@knowhow/connectors-runtime";

import type { CodeContainerResolver, CodeInstanceConfig } from "../domain/container-resolver.js";
import { CodeConnector } from "./code-connector.js";
import { scriptedGitExec } from "./code-test-support.js";
import { StaticCodeContainerResolver } from "./static-container-resolver.js";

const container = { key: "backend", repo: "backend", repoPath: "/repos/backend", branch: "main" };
const instance = (tenantId: string, connectorInstance = `i-${tenantId}`): CodeInstanceConfig => ({ connectorInstance, tenantId, containers: [container] });

describe("StaticCodeContainerResolver", () => {
  it("resolves a configured container per tenant and key, undefined otherwise", async () => {
    const resolver = new StaticCodeContainerResolver([instance("acme")]);
    expect(await resolver.resolve("acme", "backend")).toEqual(container);
    expect(await resolver.resolve("other", "backend")).toBeUndefined();
    expect(await resolver.resolve("acme", "nope")).toBeUndefined();
  });

  it("throws on a duplicate (tenant, containerKey) across instances", () => {
    expect(() => new StaticCodeContainerResolver([instance("acme", "a"), instance("acme", "b")])).toThrow("more than once");
  });

  it("allows the same key for different tenants", () => {
    expect(() => new StaticCodeContainerResolver([instance("acme"), instance("globex")])).not.toThrow();
  });
});

describe("CodeConnector with an injected resolver", () => {
  const req = { tenantId: "acme", containerKey: "backend", cursor: null, limit: 25 };

  it("looks the container up on every call, so a container that appears later is served", async () => {
    let known = false;
    const resolver: CodeContainerResolver = { resolve: async () => (known ? container : undefined) };
    const connector = new CodeConnector(resolver, scriptedGitExec({ "rev-parse --verify main": "sha\n", "ls-tree -r sha": "" }));
    await expect(connector.fetchAll(req)).rejects.toMatchObject({ kind: "permanent" });
    known = true;
    await expect(connector.fetchAll(req)).resolves.toMatchObject({ hasMore: false });
  });

  it("reports a failing resolver as a transient connector error", async () => {
    const connector = new CodeConnector({ resolve: async () => { throw new Error("db down"); } }, scriptedGitExec({}));
    const error = await connector.fetchAll(req).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect(error).toMatchObject({ kind: "transient" });
  });
});

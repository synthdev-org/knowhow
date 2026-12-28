import { describe, expect, it, vi } from "vitest";

import type { Credential, IdentityResolver, Resolved, WikiIngressRecord, WikiIngressStore } from "@knowhow/identity";

import type { StructureStore } from "../../domain/ports.js";
import type { TenantConfigRecord } from "../../domain/dtos.js";
import { browserLinkCredentialParams, extractIngressCredentialParts, resolveWikiRequest, type WikiEdgeDeps } from "./edge.js";
import { WikiAuthError } from "./wiki-auth-error.js";

const NOW = "2026-07-24T00:00:00.000Z";

function tenantConfig(overrides: Partial<TenantConfigRecord> = {}): TenantConfigRecord {
  return { tenantId: "t-1", accessLevel: "internal", status: "active", createdAt: NOW, updatedAt: NOW, ...overrides };
}

function ingressRecord(overrides: Partial<WikiIngressRecord> = {}): WikiIngressRecord {
  return { tenantId: "t-1", secretHash: null, status: "active", ...overrides };
}

function buildDeps(overrides: Partial<WikiEdgeDeps> = {}): WikiEdgeDeps {
  const wikiIngressStore: WikiIngressStore = {
    findByIngressKey: async (key) => (key === "acme" ? ingressRecord() : null),
  };
  const structureStore: Pick<StructureStore, "getTenantConfig"> = {
    getTenantConfig: async (tenantId) => (tenantId === "t-1" ? tenantConfig() : null),
  };
  const identityResolver: IdentityResolver = {
    resolve: async (credential: Credential): Promise<Resolved> => {
      if (credential.kind === "wiki_request" && credential.ingressKey === "acme") {
        return { ok: true, principal: { tenantId: "t-1", accessLevel: credential.fixedAccessLevel, subject: "wiki:acme" } };
      }
      return { ok: false, reason: "unauthenticated" };
    },
  };
  return { wikiIngressStore, structureStore, identityResolver, ...overrides };
}

describe("extractIngressCredentialParts", () => {
  it("prefers the explicit header pair when present", () => {
    const headers = { "x-wiki-ingress-key": "acme", "x-wiki-shared-secret": "shh", host: "other.wiki.knowhow.internal" };
    const url = new URL("http://internal/wiki/api/structure?ingress_key=ignored");
    expect(extractIngressCredentialParts(headers, url)).toEqual({ ingressKey: "acme", sharedSecret: "shh" });
  });

  it("falls back to query params when no header is present", () => {
    const headers = {};
    const url = new URL("http://internal/wiki/api/structure?ingress_key=acme&secret=shh");
    expect(extractIngressCredentialParts(headers, url)).toEqual({ ingressKey: "acme", sharedSecret: "shh" });
  });

  it("falls back to a Host subdomain when no header/query param is present", () => {
    const headers = { host: "acme.wiki.knowhow.internal" };
    const url = new URL("http://internal/wiki/api/structure");
    expect(extractIngressCredentialParts(headers, url)).toEqual({ ingressKey: "acme", sharedSecret: undefined });
  });

  it("never treats a bare two-label host (local dev) as a subdomain match", () => {
    const headers = { host: "localhost:3000" };
    const url = new URL("http://internal/wiki/api/structure");
    expect(extractIngressCredentialParts(headers, url)).toBeUndefined();
  });

  it("never treats a bare IPv4 host (local dev without DNS) as a subdomain match", () => {
    const headers = { host: "127.0.0.1:3000" };
    const url = new URL("http://internal/wiki/api/structure");
    expect(extractIngressCredentialParts(headers, url)).toBeUndefined();
  });

  it("returns undefined when nothing is present", () => {
    expect(extractIngressCredentialParts({}, new URL("http://internal/wiki"))).toBeUndefined();
  });
});

describe("browserLinkCredentialParams", () => {
  it("returns the ingress key + secret when both are present as query params", () => {
    const url = new URL("http://internal/wiki/page/widgets?ingress_key=acme&secret=shh");
    expect(browserLinkCredentialParams(url)).toEqual({ ingressKey: "acme", sharedSecret: "shh" });
  });

  it("returns the ingress key alone when no secret query param is present", () => {
    const url = new URL("http://internal/wiki/page/widgets?ingress_key=acme");
    expect(browserLinkCredentialParams(url)).toEqual({ ingressKey: "acme", sharedSecret: undefined });
  });

  it("returns undefined when the URL carries no ingress_key query param — a header-sourced or subdomain-sourced credential can't be replayed by a plain <a>/<form> click regardless, so there is nothing to propagate", () => {
    expect(browserLinkCredentialParams(new URL("http://internal/wiki/page/widgets"))).toBeUndefined();
  });
});

describe("resolveWikiRequest", () => {
  it("throws unauthenticated when no ingress credential can be extracted", async () => {
    await expect(resolveWikiRequest({}, new URL("http://internal/wiki"), buildDeps())).rejects.toMatchObject({
      reason: "unauthenticated",
    });
  });

  it("throws unauthenticated when the ingress key doesn't resolve to a record", async () => {
    const headers = { "x-wiki-ingress-key": "unknown-key" };
    await expect(resolveWikiRequest(headers, new URL("http://internal/wiki"), buildDeps())).rejects.toBeInstanceOf(WikiAuthError);
  });

  it("throws unauthenticated when the ingress record is revoked", async () => {
    const deps = buildDeps({
      wikiIngressStore: { findByIngressKey: async () => ingressRecord({ status: "revoked" }) },
    });
    const headers = { "x-wiki-ingress-key": "acme" };
    await expect(resolveWikiRequest(headers, new URL("http://internal/wiki"), deps)).rejects.toMatchObject({
      reason: "unauthenticated",
    });
  });

  it("throws tenant_unusable when the resolved tenant has no wiki.tenant_config row yet", async () => {
    const deps = buildDeps({ structureStore: { getTenantConfig: async () => null } });
    const headers = { "x-wiki-ingress-key": "acme" };
    await expect(resolveWikiRequest(headers, new URL("http://internal/wiki"), deps)).rejects.toMatchObject({
      reason: "tenant_unusable",
    });
  });

  it("throws go_live_pending when the tenant's wiki is not yet live (spec-wiki.md FR7 — dry-run/preview only until EvaluateGoLiveReadiness's gate is satisfied)", async () => {
    const deps = buildDeps({
      structureStore: { getTenantConfig: async () => tenantConfig({ status: "go-live-pending" }) },
    });
    const headers = { "x-wiki-ingress-key": "acme" };
    await expect(resolveWikiRequest(headers, new URL("http://internal/wiki"), deps)).rejects.toMatchObject({
      reason: "go_live_pending",
    });
  });

  it("propagates the IdentityResolver's own failure reason (e.g. a bad shared secret)", async () => {
    const deps = buildDeps({
      identityResolver: { resolve: async () => ({ ok: false, reason: "unauthenticated" }) },
    });
    const headers = { "x-wiki-ingress-key": "acme", "x-wiki-shared-secret": "wrong" };
    await expect(resolveWikiRequest(headers, new URL("http://internal/wiki"), deps)).rejects.toMatchObject({
      reason: "unauthenticated",
    });
  });

  it("on success, builds a QueryContext from ONLY the server-resolved Principal — a forged tenant_id/access_level header or query param is completely ignored", async () => {
    const headers = {
      "x-wiki-ingress-key": "acme",
      // Forged claims an attacker might try — resolveWikiRequest never reads
      // these at all, so they must have zero effect on the result.
      "x-tenant-id": "evil-tenant",
      "x-access-level": "confidential",
    };
    const url = new URL("http://internal/wiki?tenant_id=evil-tenant&access_level=confidential");

    const queryContext = await resolveWikiRequest(headers, url, buildDeps());

    expect(queryContext.tenantId).toBe("t-1");
    expect(queryContext.accessLevel).toBe("internal"); // from wiki.tenant_config, not the forged header
    expect(queryContext.includeSuperseded).toBe(false);
    expect(queryContext.includeExpired).toBe(false);
  });

  it("never carries a viewer, even with a spoofed viewer header/param (org rows only), and reports a wiki read", async () => {
    const onVisibilityRead = vi.fn();
    const headers = { "x-wiki-ingress-key": "acme", "x-viewer": "member-a", "x-member-id": "member-a" };
    const url = new URL("http://internal/wiki?viewer=member-a&member_id=member-a");

    const queryContext = await resolveWikiRequest(headers, url, buildDeps({ onVisibilityRead }));

    expect(queryContext.viewer).toBeUndefined();
    expect("viewer" in queryContext).toBe(false);
    expect(onVisibilityRead).toHaveBeenCalledExactlyOnceWith("wiki");
  });
});

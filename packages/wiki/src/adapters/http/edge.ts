// The request-edge identity resolution for wiki/adapters/http
// (plan-phase-6.md "7. The HTTP edge + WikiRequestResolver"). Mirrors
// mcp-server/'s adapters/http/edge.ts convention (normalize raw request ->
// `Credential` -> resolved `Principal`/`QueryContext`, throwing before any
// downstream port call on failure) with ONE extra step mcp-server's edge
// does not need: `fixedAccessLevel` must be supplied BY wiki/adapters/http,
// read from `wiki.tenant_config.access_level` (architecture rule 11 —
// identity/ must never read wiki/'s schema), which requires knowing the
// tenant BEFORE the `Credential` can even be built.
//
// This means wiki/adapters/http performs its OWN ingressKey -> tenantId
// lookup here (via identity/'s already-exported, already-public
// `WikiIngressStore` port — a legitimate `wiki/ -> identity/` port call, not
// a schema violation: identity/ is not reading wiki/'s data, wiki/ is
// reading identity/'s, through identity/'s own public door, rule 7) BEFORE
// constructing the `Credential`, then calls `identityResolver.resolve()`
// (the injected `WikiRequestResolver`) for the FULL identity
// resolution/usability gate, which necessarily repeats a subset of that same
// lookup internally. JUDGMENT CALL (see this stage's final report): this
// duplication is the accepted, minimal way to satisfy "fixedAccessLevel
// supplied by wiki/, never looked up by identity/" without inventing a new
// cross-module port just to carry `access_level` back out of the resolver.
//
// TENANT RESOLUTION SOURCES this stage supports (spec-wiki.md / plan-phase-6.md
// leave this "your call, document it" — JUDGMENT CALL): tried in order,
// most-explicit first —
//   1. `X-Wiki-Ingress-Key` (+ optional `X-Wiki-Shared-Secret`) headers —
//      the dev/testing-friendly path this stage's own tests and the phase's
//      E2E exercise directly, no DNS/subdomain setup required.
//   2. `?ingress_key=` (+ optional `?secret=`) query params — same
//      explicitness, useful for a plain browser link.
//   3. A subdomain heuristic on the `Host` header (`<ingressKey>.wiki.knowhow.internal`
//      -> ingressKey `acme`) — the "production" mechanism `spec-wiki.md`
//      names first; a bare one/two-label host (`localhost`, `127.0.0.1`)
//      never matches, so local dev without DNS falls through cleanly to "no
//      credential" rather than misparsing.
// Path-prefix routing (`/wiki/acme/...`) is deliberately NOT supported —
// this stage's fixed JSON API paths (`GET /wiki/api/page/{ref}`, etc.) have
// no tenant segment, so a path-prefix scheme would conflict with them.
import type { Credential, IdentityResolver, WikiIngressStore } from "@knowhow/identity";

import type { QueryContext } from "../../domain/dtos.js";
import type { StructureStore } from "../../domain/ports.js";
import { WikiAuthError } from "./wiki-auth-error.js";

export interface RequestHeaders {
  [name: string]: string | string[] | undefined;
}

export interface IngressCredentialParts {
  ingressKey: string;
  sharedSecret?: string;
}

const INGRESS_KEY_HEADER = "x-wiki-ingress-key";
const SHARED_SECRET_HEADER = "x-wiki-shared-secret";
const INGRESS_KEY_QUERY_PARAM = "ingress_key";
const SHARED_SECRET_QUERY_PARAM = "secret";
/** A subdomain match needs at least this many dot-separated labels
 * (`<ingressKey>.<...rest>`) — see this file's header comment, source 3. */
const MIN_SUBDOMAIN_LABELS = 3;
/** A bare IPv4 literal (e.g. `127.0.0.1`) has 4 dot-separated labels — enough
 * to clear MIN_SUBDOMAIN_LABELS — but is not a subdomain of anything, so it
 * must be excluded explicitly to honor this file's header comment's promise
 * that `127.0.0.1` falls through to "no credential" like `localhost` does. */
const IPV4_LITERAL_PATTERN = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

function headerValue(headers: RequestHeaders, name: string): string | undefined {
  const raw = headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

function nonEmpty(value: string | undefined | null): string | undefined {
  return value === undefined || value === null || value.length === 0 ? undefined : value;
}

/** Normalizes a raw request into `{ingressKey, sharedSecret?}`, or
 * `undefined` if none of the three supported sources (see header comment)
 * produced one — never guesses. */
export function extractIngressCredentialParts(headers: RequestHeaders, url: URL): IngressCredentialParts | undefined {
  const headerKey = nonEmpty(headerValue(headers, INGRESS_KEY_HEADER));
  if (headerKey !== undefined) {
    return { ingressKey: headerKey, sharedSecret: nonEmpty(headerValue(headers, SHARED_SECRET_HEADER)) };
  }

  const queryKey = nonEmpty(url.searchParams.get(INGRESS_KEY_QUERY_PARAM));
  if (queryKey !== undefined) {
    return { ingressKey: queryKey, sharedSecret: nonEmpty(url.searchParams.get(SHARED_SECRET_QUERY_PARAM)) };
  }

  const host = headerValue(headers, "host");
  if (host !== undefined) {
    const hostname = host.split(":")[0] ?? "";
    if (!IPV4_LITERAL_PATTERN.test(hostname)) {
      const labels = hostname.split(".");
      const firstLabel = nonEmpty(labels[0]);
      if (labels.length >= MIN_SUBDOMAIN_LABELS && firstLabel !== undefined) {
        return { ingressKey: firstLabel, sharedSecret: undefined };
      }
    }
  }

  return undefined;
}

/**
 * The credential to propagate through the reference display app's OWN
 * links/forms so a real browser session doesn't silently lose auth after the
 * first click (this file's header comment, source 2: the query-param scheme
 * is explicitly "useful for a plain browser link" — that only holds if every
 * subsequent link/form on the rendered page carries it forward too, since a
 * plain `<a>`/`<form method=get>` navigation does not replay the previous
 * request's query string on its own).
 *
 * Deliberately reads ONLY the URL's own query params, never headers/
 * subdomain: a header-sourced credential (source 1) can't be replayed by a
 * normal browser navigation regardless of anything this function returns,
 * and a subdomain-sourced one (source 3) needs no propagation since the
 * `Host` header persists across same-origin navigation for free.
 */
export function browserLinkCredentialParams(url: URL): IngressCredentialParts | undefined {
  const ingressKey = nonEmpty(url.searchParams.get(INGRESS_KEY_QUERY_PARAM));
  if (ingressKey === undefined) {
    return undefined;
  }
  return { ingressKey, sharedSecret: nonEmpty(url.searchParams.get(SHARED_SECRET_QUERY_PARAM)) };
}

export interface WikiEdgeDeps {
  wikiIngressStore: WikiIngressStore;
  structureStore: Pick<StructureStore, "getTenantConfig">;
  identityResolver: IdentityResolver;
  /** `memory_visibility_reads_total{surface="wiki",viewer_kind="none"}` — spec-shared-memory.md finding 11. */
  onVisibilityRead?(surface: "wiki"): void;
}

/**
 * The full request-edge flow: raw headers/URL -> `QueryContext`, or a thrown
 * `WikiAuthError`. Callers (wiki-http-server.ts) MUST NOT invoke any
 * `WikiContent`/`search/app` method until this resolves successfully — that
 * invariant is enforced by this function's signature (returns a real
 * `QueryContext` or throws), not by convention at each call site. `tenantId`/
 * `accessLevel` are NEVER caller-supplied: every field on the returned
 * `QueryContext` is derived from the server-side ingress lookup + the
 * resolved `Principal`, never echoed from a request header/query param.
 */
export async function resolveWikiRequest(headers: RequestHeaders, url: URL, deps: WikiEdgeDeps): Promise<QueryContext> {
  const parts = extractIngressCredentialParts(headers, url);
  if (parts === undefined) {
    throw new WikiAuthError("unauthenticated");
  }

  const ingressRecord = await deps.wikiIngressStore.findByIngressKey(parts.ingressKey);
  if (ingressRecord === null || ingressRecord.status !== "active") {
    throw new WikiAuthError("unauthenticated");
  }

  const tenantConfig = await deps.structureStore.getTenantConfig(ingressRecord.tenantId);
  if (tenantConfig === null) {
    // A tenant with an active ingress row but no wiki.tenant_config row has
    // not been onboarded to the wiki yet — a real (if unusual) state, not a
    // crash: treated the same as "tenant unusable".
    throw new WikiAuthError("tenant_unusable");
  }

  // spec-wiki.md FR7: "Until [EvaluateGoLiveReadiness's gate is satisfied],
  // that tenant is queryable in dry-run/preview only." v1 ships no rendered
  // preview surface (OQ5, still deferred) — FR7 point 6 routes structural
  // diffs through the SAME admin-action mechanism as FR9
  // (../../tooling/wiki-admin-cli.ts), never the public HTTP surface — so a
  // go-live-pending tenant's public requests are rejected outright here,
  // before any WikiContent/search/app call, exactly like every other
  // pre-port-call auth failure this function guards against.
  if (tenantConfig.status === "go-live-pending") {
    throw new WikiAuthError("go_live_pending");
  }

  const credential: Credential = {
    kind: "wiki_request",
    ingressKey: parts.ingressKey,
    sharedSecret: parts.sharedSecret,
    fixedAccessLevel: tenantConfig.accessLevel,
  };

  const resolved = await deps.identityResolver.resolve(credential);
  if (!resolved.ok) {
    throw new WikiAuthError(resolved.reason);
  }

  // spec-shared-memory.md findings 5/10: the wiki ingress subject (`wiki:<key>`) is never a viewer, so this context
  // deliberately sets no `viewer` key: org-visible rows only. Do not add one (laws/wiki-export-no-viewer.test.ts).
  deps.onVisibilityRead?.("wiki");
  return {
    tenantId: resolved.principal.tenantId,
    accessLevel: resolved.principal.accessLevel,
    asOf: new Date().toISOString(),
    includeSuperseded: false,
    includeExpired: false,
  };
}

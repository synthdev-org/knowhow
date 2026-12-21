// The fetch used for project-built Confluence instances (Phase 8C, R4): the host is checked on EVERY request (the guard's
// DNS check and the socket connect are separate steps, so a per-resolve check would be weaker), redirects are never
// followed, and the body is capped. Env-declared instances never use it (they are operator-trusted, R6).
// Residual, accepted and documented in docs/ops/hosting.md: the checked address is not pinned to the socket (DNS rebinding).

import { capResponseBody, isAllowedHostInProduction, noRedirectFetch } from "@knowhow/net-guards";

/** Fixed text on purpose: it must not say why a host was refused (no oracle). The connector maps it by `name`. */
export class HostNotAllowedError extends Error {
  constructor() {
    super("host is not allowed");
    this.name = "HostNotAllowedError";
  }
}

export const CONFLUENCE_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export interface ConfluenceGuard {
  readonly isAllowedHost: (url: URL) => Promise<boolean>;
  readonly guardedFetch: typeof fetch;
}

export function createConfluenceGuard(options: { readonly allowPrivateNetwork: boolean }, maxBytes = CONFLUENCE_MAX_RESPONSE_BYTES): ConfluenceGuard {
  const isAllowedHost = (url: URL): Promise<boolean> => isAllowedHostInProduction(url, { allowPrivateNetwork: options.allowPrivateNetwork });
  const guardedFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (!(await isAllowedHost(url).catch(() => false))) throw new HostNotAllowedError();
    return capResponseBody(await noRedirectFetch(input, init), maxBytes);
  };
  return { isAllowedHost, guardedFetch };
}

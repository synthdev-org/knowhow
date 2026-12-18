// The GitHub App manifest (Phase 7B): exactly two read permissions, no events, webhook inactive. Pure.

import type { GithubAccountType } from "../domain/github.js";

export const GITHUB_APP_PERMISSIONS = { contents: "read", metadata: "read" } as const;

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const isGithubLogin = (value: unknown): value is string => typeof value === "string" && GITHUB_LOGIN.test(value) && !value.includes("--");

/** App names are unique across GitHub and capped at 34 characters: suggest one carrying the account name. */
export function suggestedAppName(accountLogin: string): string {
  return `knowhow-${accountLogin}`.slice(0, 34);
}

export function buildManifest(input: { accountLogin: string; publicBaseUrl: string; apiPath: string }): Record<string, unknown> {
  const base = input.publicBaseUrl.replace(/\/+$/, "");
  return {
    name: suggestedAppName(input.accountLogin),
    url: base,
    redirect_url: `${base}${input.apiPath}/github/manifest-callback`,
    setup_url: `${base}${input.apiPath}/github/setup-callback`,
    // GitHub sends the installing user's OAuth code to the setup URL, which is how ownership is proven.
    request_oauth_on_install: true,
    setup_on_update: false,
    public: false,
    hook_attributes: { url: `${base}/github-webhook-unused`, active: false },
    default_events: [],
    default_permissions: { ...GITHUB_APP_PERMISSIONS },
  };
}

/** Where the browser posts the manifest: the account's own "new app" page. `login` must already be validated. */
export function registerUrl(accountType: GithubAccountType, accountLogin: string, state: string): string {
  const path = accountType === "organization" ? `/organizations/${accountLogin}/settings/apps/new` : "/settings/apps/new";
  return `https://github.com${path}?state=${encodeURIComponent(state)}`;
}

export function installUrl(appSlug: string, state: string): string {
  return `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new?state=${encodeURIComponent(state)}`;
}

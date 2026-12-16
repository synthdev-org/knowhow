import { describe, expect, it } from "vitest";

import type { VerifiedIdToken } from "./oidc-client.js";
import type { OidcConfig } from "./oidc-config.js";
import { decideOidcSignIn } from "./oidc-linking.js";
import type { User } from "./user.js";

const NOW = "2026-12-16T00:00:00.000Z";
const CONFIG: OidcConfig = {
  id: "oidc-1",
  tenantId: "tenant-1",
  issuer: "https://idp.example.com",
  clientId: "client",
  allowedEmailDomain: "acme.com",
  ssoEnforced: false,
  status: "active",
  hasBeenUsedSuccessfully: false,
  createdAt: NOW,
  updatedAt: NOW,
};
const GOOGLE: OidcConfig = { ...CONFIG, issuer: "https://accounts.google.com" };
const TOKEN: VerifiedIdToken = { subject: "sub-1", email: "jo@acme.com", emailVerified: true };
const USER: User = { id: "user-1", tenantId: "tenant-1", email: "jo@acme.com", passwordHash: "h", role: "admin", status: "active", createdAt: NOW, updatedAt: NOW };

describe("decideOidcSignIn", () => {
  it("links an active user of the tenant with a verified address in the domain", () => {
    expect(decideOidcSignIn(TOKEN, CONFIG, USER)).toEqual({ action: "link", user: USER });
  });

  it("provisions when no user has the address", () => {
    expect(decideOidcSignIn(TOKEN, CONFIG, null)).toEqual({ action: "provision", email: "jo@acme.com" });
  });

  it("links a Google Workspace account whose hd is the configured domain", () => {
    expect(decideOidcSignIn({ ...TOKEN, hostedDomain: "Acme.com" }, GOOGLE, USER)).toEqual({ action: "link", user: USER });
  });

  it.each<[string, Partial<VerifiedIdToken>, OidcConfig, User | null, string]>([
    ["an unverified address", { emailVerified: false }, CONFIG, USER, "email_not_verified"],
    ["no address", { email: undefined }, CONFIG, null, "email_not_verified"],
    ["another domain", { email: "jo@acme.com.evil.com" }, CONFIG, USER, "domain_not_allowed"],
    ["a public domain", { email: "jo@gmail.com" }, { ...CONFIG, allowedEmailDomain: "gmail.com" }, USER, "domain_not_allowed"],
    ["another tenant's user", {}, CONFIG, { ...USER, tenantId: "tenant-2" }, "user_not_eligible"],
    ["a suspended user", {}, CONFIG, { ...USER, status: "suspended" }, "user_not_eligible"],
    ["Google without hd", {}, GOOGLE, USER, "hd_mismatch"],
    ["Google with another hd, even to provision", { hostedDomain: "other.com" }, GOOGLE, null, "hd_mismatch"],
    ["a trailing-slash Google issuer without hd", {}, { ...CONFIG, issuer: "https://Accounts.Google.com/" }, USER, "hd_mismatch"],
  ])("refuses %s", (_name, token, config, user, reason) => {
    expect(decideOidcSignIn({ ...TOKEN, ...token }, config, user)).toEqual({ action: "refuse", reason });
  });
});

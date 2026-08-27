// identity/app's management use case (mirrors app/issue-api-key.ts EXACTLY).
// Orchestrates the `WikiIngressIssuer` port — identity/'s own public surface
// for minting a wiki-ingress mapping. Exists specifically so the Phase 6
// wiki system E2E can seed its ingress fixture through a public entry point,
// never raw SQL against identity/'s internals (rule-testing rule 8).
// Additive to the already-frozen `IdentityResolver` port — a new class/port,
// not a signature change to it.

import type { ProvisionWikiIngressInput, ProvisionedWikiIngress, WikiIngressIssuer } from "../domain/wiki-ingress-issuer.js";

export interface ProvisionWikiIngressDeps {
  wikiIngressIssuer: WikiIngressIssuer;
}

export class ProvisionWikiIngress {
  constructor(private readonly deps: ProvisionWikiIngressDeps) {}

  async execute(input: ProvisionWikiIngressInput): Promise<ProvisionedWikiIngress> {
    return this.deps.wikiIngressIssuer.provision(input);
  }
}

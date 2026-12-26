// Login-method discovery: asks the SSO port how this email signs in. The guard (sso-guard.ts) turns any provider
// failure into `{ method: "password" }`, so this never blocks a password login.
import type { SsoLoginMethod, SsoLoginPort } from "@knowhow/tier1-ports";

import { NoOpSsoLoginPort } from "../domain/sso-noop.js";

export interface ResolveLoginMethodDeps {
  sso?: Pick<SsoLoginPort, "resolveLoginMethod">;
}

export class ResolveLoginMethod {
  private readonly deps: ResolveLoginMethodDeps;

  constructor(deps: ResolveLoginMethodDeps = {}) {
    this.deps = deps;
  }

  async execute(input: { email: string; redirectUri: string }): Promise<SsoLoginMethod> {
    return await (this.deps.sso ?? NoOpSsoLoginPort).resolveLoginMethod(input);
  }
}

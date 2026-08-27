// Driven port composed by `SelfHostedTokenSource` only, via `RefreshLicenseState`
// (spec-licensing.md Decision 2, Ports). `HttpLicenseCheckClient`
// (adapters/http/) is the sole implementation.

export interface LicenseCheckClient {
  /**
   * `instanceId`: a random UUID generated once at first boot and persisted
   * (Schema) — lets the vendor's issuance/ops process detect one `licenseId`
   * checking in from many `instanceId`s (2026-08-04 amendment). The response
   * contract is unchanged: `licensing/` only ever sees
   * active/revoked/unreachable, never anything `instanceId`-specific.
   */
  check(licenseId: string, instanceId: string): Promise<{ result: "active" | "revoked" } | { result: "unreachable" }>;
}

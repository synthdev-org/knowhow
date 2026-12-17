// docs/specs/spec-sso.md "Domain model" — plain data only (architecture rule
// 4). Links an accounts.user to the IdP-asserted subject that authenticates
// it (docs/plans/plan-sso-delivery.md Phase 4, R10).

export interface OidcIdentity {
  id: string;
  tenantId: string;
  userId: string;
  /** The configured issuer, verbatim, that asserted `subject`. */
  issuer: string;
  /** The IdP's `sub` claim. */
  subject: string;
  createdAt: string;
}

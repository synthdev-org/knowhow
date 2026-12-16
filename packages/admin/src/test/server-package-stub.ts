// `@knowhow/accounts/http-contract` imports one constant each from
// connectors-webhook and wiki, whose barrels reach Node modules. The production
// build tree-shakes those away; the dev-mode browser test run does not. The
// values only feed request validation, which layout tests never run.
export const MIN_SIGNING_SECRET_LENGTH = 0;
export const MIN_API_TOKEN_LENGTH = 0;

// Sensitive-name matcher (PRD R18): files that must never be read, excerpted or cited, in addition
// to the container's own excludes (which the reader applies in SQL). Stdlib-only on purpose:
// `picomatch` stays in connectors/code. Matching is on the basename, case-insensitive, any depth.

const SENSITIVE_BASENAME = [
  /^\.env(?:\.|$)/, // .env, .env.local, .env.production.example
  /\.pem$/,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/, // id_rsa, id_rsa.pub
  /^credentials\.json$/,
  // Infrastructure secrets (plan-conventions-pattern-catalog.md Phase 1, defence in depth over the connector's own excludes).
  /\.tfvars$/, // *.tfvars and *.auto.tfvars
  /^terraform\.tfstate/,
  /\.vault$/,
  /^secrets\.ya?ml$/,
  /^values-secret/,
  /\.kubeconfig$/,
];

export function isSensitivePath(path: string): boolean {
  const basename = (path.split(/[\\/]/).pop() ?? "").toLowerCase();
  return SENSITIVE_BASENAME.some((re) => re.test(basename));
}

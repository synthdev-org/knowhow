// GitHubInstanceResolver: per-call lookup of the credential for one repository, owned by the connector (rule 3), so config
// can come from env (the array constructor form) or from a database (projects/, wired at the composition root). Plain data
// only (rule 10). `resolve` may reject; the connector reports that as a transient ConnectorError with a fixed message, never
// the rejection's text. A miss (`undefined`) is permanent. The connector never logs or keeps the returned token.
export interface ResolvedGitHubRepository {
  readonly baseUrl: string;
  readonly apiToken: string;
}

export interface GitHubInstanceResolver {
  resolve(tenantId: string, repoFullName: string): Promise<ResolvedGitHubRepository | undefined>;
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

/** `owner/repo` as GitHub names them. Checked again at the connector edge before it goes into a URL path (stored rows are not trusted). */
export function isGitHubRepoFullName(value: string): boolean {
  const parts = value.split("/");
  const [owner, repo] = parts;
  return parts.length === 2 && OWNER.test(owner ?? "") && REPO.test(repo ?? "") && repo !== "." && repo !== "..";
}

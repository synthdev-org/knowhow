// A bounded, live check that a token can read the issues of one repository (Phase 8 R13): one `issues?per_page=1` call. Only
// the outcome leaves: never GitHub's error text, status or timing (no oracle). The host is fixed (api.github.com), so there is
// no SSRF surface. The token is only sent as the Authorization header and is never logged or echoed.
import { isGitHubRepoFullName } from "../domain/instance-resolver.js";
import type { FetchImpl } from "./github-api-client.js";

export type GitHubProbeOutcome = "ok" | "refused" | "unreachable";

const PROBE_TIMEOUT_MS = 5_000;

export async function probeGitHubRepository(repoFullName: string, apiToken: string, fetchImpl: FetchImpl = fetch): Promise<GitHubProbeOutcome> {
  if (!isGitHubRepoFullName(repoFullName)) return "refused";
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repoFullName}/issues?state=all&per_page=1`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiToken}`, Accept: "application/vnd.github+json" },
      redirect: "error",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (response.ok) return "ok";
    // 403 with budget left (or 401/404) means this token cannot read these issues; a rate limit or a 5xx is not the token's fault.
    const limited = response.headers.get("x-ratelimit-remaining") === "0" || response.headers.get("retry-after") !== null;
    if (response.status === 401 || response.status === 404 || (response.status === 403 && !limited)) return "refused";
    return "unreachable";
  } catch {
    return "unreachable";
  }
}

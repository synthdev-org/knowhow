// `--repo R` -> the wire scope `note:<slug>` (spec-agent-notes.md D3). The slug grammar mirrors the server's
// (packages/agent-notes `repo`): a lowercase slug with at most one `/`. A value that does not match is
// refused client-side rather than sent as a scope string.
const REPO_SLUG = /^[a-z0-9][a-z0-9._-]{0,99}(\/[a-z0-9][a-z0-9._-]{0,99})?$/;

export function noteScopeFor(repo: string | undefined): string | undefined {
  return repo !== undefined && REPO_SLUG.test(repo) ? `note:${repo}` : undefined;
}

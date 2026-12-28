// The ONE viewer predicate (spec-shared-memory.md R5/R8, finding 10): a document is readable iff it is `org`, or its
// owner is the viewer. A NULL viewer makes `owner_subject = $n` NULL, so it reads `org` rows only. Deliberately no
// IS NULL / COALESCE / IS NOT DISTINCT FROM: a missing viewer must narrow, never widen. Composed by every read
// adapter over `documents`; never copied.
// Review S3/F4: an expired note (expires_at <= now()) is also unreadable, so a note is hidden the moment it expires even
// when the sweep is off, late or failing. The sweep itself (listExpired) is writer-side and uses neither predicate.
export const viewerFilterSql = (alias: string, viewerParam: string): string =>
  `((${alias}.visibility = 'org' OR ${alias}.owner_subject = ${viewerParam}::text)
    AND (${alias}.expires_at IS NULL OR ${alias}.expires_at > now()))`; // own line: the viewer-column pins forbid IS NULL on the visibility line

/** searchCandidates arms (dense + lexical): the documents row is aliased `d`, the viewer is bound as $13. */
export const VIEWER_FILTER_SQL = viewerFilterSql("d", "$13");

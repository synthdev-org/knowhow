// The ONE viewer predicate (spec-shared-memory.md R5/R8, finding 10): a document is readable iff it is `org`, or its
// owner is the viewer. A NULL viewer makes `owner_subject = $n` NULL, so it reads `org` rows only. Deliberately no
// IS NULL / COALESCE / IS NOT DISTINCT FROM: a missing viewer must narrow, never widen. Composed by every read
// adapter over `documents`; never copied.
// Review S3/F4: an expired note (expires_at <= now()) is also unreadable, so a note is hidden the moment it expires even
// when the sweep is off, late or failing. The sweep itself (listExpired) is writer-side and uses neither predicate.
// plan-memory-groups.md D1: a third arm, `group` rows whose group_id is in the viewer's bound uuid[] set (resolved per
// request from live membership, never cached, never from the wire). An empty or missing set matches nothing.
export const viewerFilterSql = (alias: string, viewerParam: string, groupsParam: string): string =>
  `((${alias}.visibility = 'org' OR ${alias}.owner_subject = ${viewerParam}::text
      OR (${alias}.visibility = 'group' AND ${alias}.group_id = ANY(${groupsParam}::uuid[])))
    AND (${alias}.expires_at IS NULL OR ${alias}.expires_at > now()))`; // own line: the viewer-column pins forbid IS NULL on the visibility line

/** searchCandidates arms (dense + lexical): the documents row is aliased `d`, the viewer is bound as $13, the group set as $14. */
export const VIEWER_FILTER_SQL = viewerFilterSql("d", "$13", "$14");

const GROUP_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The bound `$n::uuid[]` value: no viewer means no groups; a malformed id is dropped (never cast-errors, never widens); sorted and deduplicated. */
export const viewerGroupsParam = (viewer: string | null | undefined, groups: readonly string[]): string[] =>
  viewer == null ? [] : [...new Set(groups.filter((g) => GROUP_UUID.test(g)).map((g) => g.toLowerCase()))].sort();

/** searchCandidates chunk/proposition arms: the optional INTERNAL document-source allowlist, bound as $15 (NULL = unrestricted). */
export const SOURCE_FILTER_SQL = "($15::text[] IS NULL OR d.source = ANY($15::text[]))";

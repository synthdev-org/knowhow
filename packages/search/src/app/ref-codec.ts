// Parses the prefixed opaque ref strings crossing the `Query` port
// (spec-mcp-server.md "Identifier scheme"; spec-search.md "Use-case
// contracts" — `GetRef(ref: string, ...)`, `GetRelated(entityRef: string,
// entityType: string | undefined, ...)`). `IndexQuery` itself only ever
// receives/returns plain `{type, id}` pairs (architecture rule 10) — this
// module is exactly the boundary where the prefixed-string ⇄ `{type, id}`
// conversion happens for the two use cases that accept a raw string ref,
// mirroring the "chunk:<uuid> rendering is a presentation concern" split
// plan-phase-4.md draws around `IndexQuery`.
//
// `entity:<uuid>` and any unrecognized prefix are invalid for `GetRef`
// (spec-mcp-server.md: "Passing an entity:<uuid> ref to knowhow_fetch is an
// INVALID_ARGUMENT, not a silent no-op") — thrown as `InvalidRefError`, never
// silently guessed.
import type { DetailRefType, ResolveEntityRequest } from "@knowhow/indexing";

import { InvalidRefError } from "./errors.js";

const DETAIL_REF_PREFIXES: Record<string, DetailRefType> = {
  doc: "document",
  chunk: "chunk",
  prop: "proposition",
};

// Aggregate refs (docs/plans/plan-workstream-4.md A10): a separate parse path
// so `parseDetailRef` keeps returning `DetailRefType`. `isUuid` is private,
// anchored and case-normalized, for the NEW prefixes only (a third copy of the
// pattern at pg-conflict-admin.ts / pg-usage-query.ts: search/app cannot import
// adapters; a shared leaf is recorded debt).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Parses a `summary:<uuid>` ref into the normalized (lower-case) id
 * `IndexQuery.getAggregateDetail` binds; `undefined` when `ref` is not a
 * `summary:` ref at all. A `summary:` prefix with a non-UUID id throws
 * `InvalidRefError`, so a malformed id never reaches the adapter's
 * `$1::uuid` cast.
 */
export function parseAggregateRef(ref: string): { type: "summary"; id: string } | undefined {
  if (!ref.startsWith("summary:")) {
    return undefined;
  }
  const id = ref.slice("summary:".length);
  if (!isUuid(id)) {
    throw new InvalidRefError(ref, "summary: ref must carry a UUID");
  }
  return { type: "summary", id: id.toLowerCase() };
}

/**
 * Parses a `GetRef`/`knowhow_fetch` ref (`doc:<uuid>` | `chunk:<uuid>` |
 * `prop:<uuid>`) into the `{type, id}` pair `IndexQuery.getDetail` expects.
 * Throws `InvalidRefError` for a malformed ref, an unrecognized prefix, or an
 * `entity:` ref (entities resolve only via `GetRelated` — never `GetRef`).
 */
export function parseDetailRef(ref: string): { type: DetailRefType; id: string } {
  const separatorIndex = ref.indexOf(":");
  if (separatorIndex <= 0 || separatorIndex === ref.length - 1) {
    throw new InvalidRefError(ref, 'must be of the form "<prefix>:<id>"');
  }
  const prefix = ref.slice(0, separatorIndex);
  const id = ref.slice(separatorIndex + 1);
  const type = DETAIL_REF_PREFIXES[prefix];
  if (type === undefined) {
    throw new InvalidRefError(
      ref,
      `unrecognized ref prefix "${prefix}" (expected "doc", "chunk", "prop", or "summary"; "entity" refs are not fetchable via GetRef)`,
    );
  }
  return { type, id };
}

const ENTITY_REF_PREFIX = "entity:";
const AGGREGATE_REF_PREFIXES = ["summary:", "community:"];

/**
 * Parses a `GetRelated`/`knowhow_related` `entityRef` (`entity:<uuid>` or a
 * bare name) plus its optional disambiguating `entityType` into the
 * `ResolveEntityRequest['selector']` shape `IndexQuery.resolveEntity` expects
 * (spec-mcp-server.md "Identifier scheme": "a bare name (no prefix)...
 * disambiguated by entityType if given"). An `entity:` prefix with an empty
 * id is malformed and throws `InvalidRefError`; any other string (with or
 * without a colon) is treated as a bare name verbatim, per the spec's own
 * framing ("accepts a bare name (no prefix) for entity_ref").
 */
export function parseEntitySelector(
  entityRef: string,
  entityType: string | undefined,
): ResolveEntityRequest["selector"] {
  // R-10: a uuid-shaped aggregate ref is never an entity name. Exact,
  // case-sensitive prefix; anything else (`summary report`, `summary:x`,
  // `Summary:<uuid>`) stays a bare-name lookup.
  const aggregatePrefix = AGGREGATE_REF_PREFIXES.find((prefix) => entityRef.startsWith(prefix));
  if (aggregatePrefix !== undefined && isUuid(entityRef.slice(aggregatePrefix.length))) {
    throw new InvalidRefError(entityRef, `${aggregatePrefix} refs are not entities; use knowhow_fetch`);
  }
  if (entityRef.startsWith(ENTITY_REF_PREFIX)) {
    const id = entityRef.slice(ENTITY_REF_PREFIX.length);
    if (id.length === 0) {
      throw new InvalidRefError(entityRef, "entity: ref is missing its id");
    }
    return { id };
  }
  return entityType === undefined ? { name: entityRef } : { name: entityRef, type: entityType };
}

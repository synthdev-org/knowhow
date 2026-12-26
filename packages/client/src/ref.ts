const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DocRef = `doc:${string}`;
export type ChunkRef = `chunk:${string}`;
export type PropRef = `prop:${string}`;
export type SummaryRef = `summary:${string}`;
export type EntityRef = `entity:${string}`;
/** Refs `knowhow_fetch` accepts. */
export type FetchableRef = DocRef | ChunkRef | PropRef | SummaryRef;
export type Ref = FetchableRef | EntityRef;
export type RefKind = "doc" | "chunk" | "prop" | "summary" | "entity";

const KINDS: readonly RefKind[] = ["doc", "chunk", "prop", "summary", "entity"];

/** Parses `<kind>:<uuid>`; returns undefined for anything else. */
export function parseRef(value: string): { kind: RefKind; id: string } | undefined {
  const i = value.indexOf(":");
  const kind = value.slice(0, i) as RefKind;
  const id = value.slice(i + 1);
  return i > 0 && KINDS.includes(kind) && UUID.test(id) ? { kind, id } : undefined;
}

export function isRef(value: unknown): value is Ref {
  return typeof value === "string" && parseRef(value) !== undefined;
}

export function isFetchableRef(value: unknown): value is FetchableRef {
  return isRef(value) && !value.startsWith("entity:");
}

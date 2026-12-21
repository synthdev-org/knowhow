// Derives the container key for a DB-created source: `<repo>`, and on a per-tenant collision `<repo>-<n>`.
// `taken` holds every key already used by this tenant for this source, including env-declared ones.

const MAX_KEY_LENGTH = 100;

/** Keys are config identifiers: keep a conservative alphabet, never blank. */
export function sanitizeKeyBase(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(0, MAX_KEY_LENGTH - 8);
  return cleaned.length > 0 ? cleaned : "repo";
}

export function deriveContainerKey(name: string, taken: ReadonlySet<string>): string {
  const base = sanitizeKeyBase(name);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

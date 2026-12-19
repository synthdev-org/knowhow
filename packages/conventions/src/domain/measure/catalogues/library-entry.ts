// Shape shared by the `library-use` catalogue files (plan-conventions-pattern-catalog.md Phase 3; agent-assessed 2026-12-19; owner may
// overrule). Data and one pure matcher; a catalogue is a fixed, reviewed vocabulary: a change here changes rendered text and needs a
// rubric re-pin (Phase 7). Library names are catalogue text, never repo text.
export type LibraryFamily = "js" | "go" | "py";

export interface LibraryEntry {
  /** The name shown in the sentence. */
  readonly name: string;
  /** The language family whose files may import it (a Go path is never read from a JS file). */
  readonly family: LibraryFamily;
  /** Module specifiers: equal to one, or below it (`spec/...`; Python also `spec.sub`). A spec ending in `/` is a prefix only (`@trpc/`). */
  readonly specs: readonly string[];
  /** The importing file's text must also contain this (e.g. NestJS `@Injectable(`: the module alone says nothing about DI). */
  readonly gate?: string;
  /** Marks an authorization (not only authentication) library: the `auth:permission-check-files-in-role` items read these only. */
  readonly authz?: boolean;
}

export function matchesEntry(e: LibraryEntry, specifier: string): boolean {
  return e.specs.some((s) => (s.endsWith("/") ? specifier.startsWith(s) : specifier === s || specifier.startsWith(`${s}/`) || (e.family === "py" && specifier.startsWith(`${s}.`))));
}

// Path-filtering (this connector's own long-documented gap, now closed —
// data-file-filter.ts's header comment: "no include/exclude/path-filtering
// knob"; spec-connectors.md's Amended note for this plan). A pure, no-I/O
// predicate over operator-supplied glob patterns (spec-connectors.md
// "Configuration": per-`code`-container `include`/`exclude`, both optional,
// no instance-level default).
import picomatch from "picomatch";

/**
 * `true` when `path` should be excluded from indexing under the configured
 * `include`/`exclude` glob patterns — include-then-exclude semantics:
 * - When `include` is non-empty, a path that matches none of its patterns is
 *   skipped.
 * - Regardless of `include`, a path matching any `exclude` pattern is
 *   skipped — `exclude` always wins, even over a path that also matches an
 *   `include` pattern (spec-connectors.md: "`exclude` wins over `include`
 *   for a path matching both").
 * - Both omitted/empty means this filter never skips (the built-in default-exclude.ts list is applied separately by the caller).
 *
 * Patterns given here are assumed already validated (see
 * {@link isValidGlobPattern}, run once at composition-root startup by
 * `connectors.config.ts`) — this function never throws on a malformed
 * pattern; picomatch's default (non-`strictBrackets`) matching degrades a
 * malformed pattern to a literal-character match rather than throwing.
 */
export function shouldSkipPath(path: string, include?: readonly string[], exclude?: readonly string[]): boolean {
  if (include && include.length > 0 && !include.some((pattern) => picomatch.isMatch(path, pattern))) {
    return true;
  }
  if (exclude && exclude.some((pattern) => picomatch.isMatch(path, pattern))) {
    return true;
  }
  return false;
}

/**
 * `true` when `pattern` compiles as a valid picomatch glob — used by
 * `connectors.config.ts`'s `parseCodeInstances` to validate a configured
 * container's `include`/`exclude` patterns eagerly at startup (an invalid
 * glob is a config error, fails fast at boot, same convention as this
 * repo's existing `scopes`/`root_page_id` validation — spec-connectors.md
 * "Config is validated at composition-root startup").
 *
 * `strictBrackets: true` is deliberately turned on ONLY for this validation
 * path — picomatch is otherwise permissive by default (an unmatched
 * `[`/`{`/`(` degrades to a literal-character match instead of throwing),
 * which would let a config author's typo silently compile into a pattern
 * that matches nothing rather than failing fast the way a real config error
 * should. {@link shouldSkipPath} above never sets this option: by the time
 * it runs, every pattern it's given already passed this check once at boot.
 */
export function isValidGlobPattern(pattern: string): boolean {
  try {
    picomatch(pattern, { strictBrackets: true });
    return true;
  } catch {
    return false;
  }
}

// Maps a `git` CLI invocation failure to the typed `ConnectorError` kind
// the runtime dispatches on (spec-connectors.md "The Connector SPI" error
// contract). Pure classification logic — the runtime, never this connector,
// decides what to DO about each kind (backoff, reschedule, quarantine);
// this module's only job is picking the right `kind`.
//
// JUDGMENT CALL (documented in this stage's final report): this source has
// no natural `rate_limited` case — a local git repository has no API rate
// limit to hit. `runConnectorConformanceSuite`'s own doc comment
// acknowledges a connector "may legitimately be unable to provoke every
// kind from a real source"; this connector's fixtures cover `auth`,
// `transient`, and `permanent` only, and this function never produces
// `rate_limited`.
import { ConnectorError } from "@knowhow/connectors-runtime";

interface GitExecFailure {
  readonly code?: string | number;
  readonly stderr?: string;
}

function isGitExecFailure(error: unknown): error is GitExecFailure {
  return typeof error === "object" && error !== null && ("code" in error || "stderr" in error);
}

function stderrOf(error: unknown): string {
  if (isGitExecFailure(error) && typeof error.stderr === "string") return error.stderr;
  return error instanceof Error ? error.message : String(error);
}

/** Failures a broken/unresolvable ref, path, or repository can never
 *  recover from by retrying unchanged. */
const PERMANENT_STDERR_PATTERN =
  /not a git repository|unknown revision or path|bad revision|ambiguous argument|is not a valid object name|fatal: bad object|needed a single revision/i;

export function classifyGitError(error: unknown): ConnectorError {
  const code = isGitExecFailure(error) ? error.code : undefined;
  const stderr = stderrOf(error);

  // Missing `git` binary or a repository path that doesn't exist on disk —
  // nothing about retrying changes this outcome.
  if (code === "ENOENT") {
    return new ConnectorError("permanent", `code connector: git or repository path not found (${stderr || String(error)})`, {
      cause: error,
    });
  }

  // Filesystem permission failure reading the repository — the closest
  // local analog to an HTTP 401/403; an operator fixing the repository's
  // permissions is the same class of out-of-band remediation an expired
  // API credential needs.
  if (code === "EACCES" || code === "EPERM") {
    return new ConnectorError("auth", `code connector: permission denied reading the repository (${stderr})`, { cause: error });
  }

  if (PERMANENT_STDERR_PATTERN.test(stderr)) {
    return new ConnectorError("permanent", `code connector: git command failed (${stderr.trim()})`, { cause: error });
  }

  // Everything else (disk I/O errors, unexpected git failures, an
  // interrupted process) is treated as retryable.
  return new ConnectorError("transient", `code connector: git command failed (${stderr.trim() || String(error)})`, { cause: error });
}

/** `true` when `error` is git output that overflowed GitCli's maxBuffer (a per-file property, not transient). */
export function isOversizeBlobError(error: unknown): boolean {
  return error instanceof ConnectorError && isGitExecFailure(error.cause) && error.cause.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
}

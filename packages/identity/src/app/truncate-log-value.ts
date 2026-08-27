// Shared logging helper for OAuthResolver/RegisterOAuthClient
// (docs/plans/plan-oidc-machine-credentials.md Phase 1) — co-located here
// rather than duplicated in both call sites. Applied to any claim-derived
// value that reaches a structured log BEFORE its signature has been
// verified (an anonymous caller's unverified iss/clientId at resolve time,
// or an authenticated admin's submitted issuer/clientId at registration
// time, defense in depth) — an unbounded or control-character-laden value
// could otherwise be used as a log-injection/log-volume vector.
//
// Does two things, not one — a guarantee that holds regardless of which
// logger this call eventually routes through, rather than relying on an
// unstated, logger-implementation-specific side effect (e.g. Node's
// default console.error/util.inspect happening to escape control
// characters):
//   1. strips non-printable/control characters, INCLUDING LF/CR (code-review
//      finding: LF/CR are the exact bytes classic log-line forging relies
//      on — leaving them in would defeat this function's own stated
//      log-injection-closing contract the moment a call site logs via
//      string templating instead of an object argument. Only tab and space
//      stay as "ordinary whitespace"; every other C0 control plus DEL is
//      removed)
//   2. caps the result to 256 chars
//
// Built from numeric character codes (String.fromCodePoint) rather than a
// regex literal with \u escapes, so this file's own source bytes contain no
// escape sequences at all — deliberately sidesteps any ambiguity a tool in
// the authoring pipeline might introduce around backslash-escaped control
// characters.

const MAX_LOG_VALUE_LENGTH = 256;

/** Upper bound on how many raw characters are ever scanned, independent of
 *  MAX_LOG_VALUE_LENGTH's own cap on the STRIPPED output (code-review
 *  finding: iterating the entire input character-by-character before any
 *  cap applied let an unbounded, attacker-controlled pre-auth claim — e.g.
 *  a multi-MB iss/clientId — force full processing on every failed resolve
 *  attempt). Deliberately generous relative to MAX_LOG_VALUE_LENGTH, not
 *  set equal to it: a hard 256-char scan window would break this file's own
 *  "strips control characters first, THEN caps to 256" contract (a run of
 *  more than 256 leading control characters, e.g. from a forged claim,
 *  would strip to nothing instead of surfacing the real signal after it).
 *  16x is enough headroom for any legitimate claim's worth of leading noise
 *  while still bounding total work to a small constant regardless of input
 *  size. */
const MAX_SCAN_LENGTH = MAX_LOG_VALUE_LENGTH * 16;

function controlCharCodesExcludingWhitespace(): number[] {
  const codes: number[] = [];
  // C0 controls 0x00-0x1F, excluding tab (0x09) only — LF (0x0A)/CR (0x0D)
  // are stripped along with the rest (code-review finding: those are the
  // bytes log-line forging actually relies on).
  for (let code = 0x00; code <= 0x1f; code += 1) {
    if (code === 0x09) {
      continue;
    }
    codes.push(code);
  }
  codes.push(0x7f); // DEL
  return codes;
}

const CONTROL_CHARS_EXCLUDING_WHITESPACE = new Set(
  // String.fromCodePoint over String.fromCharCode (SonarQube typescript:S7758):
  // behaviorally identical here since every code is a C0 control or DEL
  // (0x00-0x1F, 0x7F), all single UTF-16 code units well within the BMP —
  // fromCodePoint's surrogate-pair handling never comes into play.
  controlCharCodesExcludingWhitespace().map((code) => String.fromCodePoint(code)),
);

export function truncateLogValue(value: string): string {
  let stripped = "";
  let scanned = 0;
  for (const char of value) {
    if (scanned >= MAX_SCAN_LENGTH || stripped.length >= MAX_LOG_VALUE_LENGTH) {
      break;
    }
    scanned += 1;
    if (!CONTROL_CHARS_EXCLUDING_WHITESPACE.has(char)) {
      stripped += char;
    }
  }
  return stripped;
}

// Shared parsing helper for the per-module `*_PORT` env vars. NOT a config
// namespace of its own (architecture rule 13 still holds — every loader
// reads only its own module's env var and keeps its own config shape); this
// is just the one correct way to turn a raw port string into a number.
//
// Why not a bare `Number(raw)`: `Number("") === 0`, so an empty env var
// (e.g. set-but-blank in a compose file or Doppler) would silently bind
// port 0 — a random ephemeral port — instead of falling through to the
// module's documented default via main.ts's `?? DEFAULT_*_PORT`. And a
// non-numeric value would produce NaN, which only explodes later as
// ERR_SOCKET_BAD_PORT deep inside `listen()` instead of as a config error.
// Delegates the blank/non-numeric handling to `parseOptionalNumber`
// (parse-number.ts) and adds only the *_PORT family's own integer/range
// validation on top.

import { parseOptionalNumber } from "./parse-number.js";

/** Parses an optional port env var. Unset or blank returns `undefined` (so
 * the caller's `?? DEFAULT` fallback applies); a present value must be an
 * integer in [1, 65535] or this throws a config error naming the variable —
 * fail fast at load time, not as ERR_SOCKET_BAD_PORT at listen time. */
export function parseOptionalPort(name: string, raw: string | undefined): number | undefined {
  const port = parseOptionalNumber(name, raw);
  if (port === undefined) {
    return undefined;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535, got "${raw}"`);
  }
  return port;
}

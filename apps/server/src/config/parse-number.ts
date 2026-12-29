// Shared parsing helper for optional numeric env vars across every module's
// config loader (architecture rule 13 still holds — each loader reads only
// its own module's env var and keeps its own config shape; this is just the
// one correct way to turn a raw numeric env-var string into a number).
//
// Why not a bare `Number(raw)`: `Number("") === 0`, so an empty env var
// (e.g. set-but-blank in a compose file or Doppler) would silently parse to
// 0 instead of falling through to the caller's `?? DEFAULT` fallback. And a
// non-numeric value would produce NaN, which only explodes later wherever
// the config value is actually used, instead of as a config error at load
// time. `parseOptionalPort` (parse-port.ts) builds on this with its own
// integer/range validation for the *_PORT family specifically.

/** Parses an optional numeric env var. Unset or blank returns `undefined`
 * (so the caller's `?? DEFAULT` fallback applies); a present value must
 * parse as a finite number or this throws a config error naming the
 * variable — fail fast at load time, not as a silent `0`/`NaN` wherever the
 * value is later consumed. */
export function parseOptionalNumber(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`${name} must be a number, got "${raw}"`);
  }
  return value;
}

/** Parses an optional non-negative-integer env var where `0` is a real value
 * (`SEARCH_MULTI_QUERY`: 0 = off). Unset or blank returns `undefined`; a
 * present value must be an integer >= 0 or this throws naming the variable. */
export function parseOptionalNonNegativeInteger(name: string, raw: string | undefined): number | undefined {
  const value = parseOptionalNumber(name, raw);
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  }
  return value;
}

/** Parses an optional positive-integer env var (a count/cap/window-size —
 * `RERANKING_MAX_CONCURRENT`, `SEARCH_RERANK_TOP_N`, and similar). Unset or
 * blank returns `undefined` (so the caller's `?? DEFAULT` fallback applies);
 * a present value must be an integer >= 1 or this throws a config error
 * naming the variable — the same "delegate to parseOptionalNumber, add this
 * family's own range check" shape as `parseOptionalPort` (parse-port.ts).
 * Zero is deliberately rejected, not treated as "unlimited": a caller that
 * wants a knob off should leave it unset, not rely on `0` silently degrading
 * whatever consumes the count (e.g. a concurrency cap of `0` would reject
 * every call instead of disabling the cap). */
export function parseOptionalPositiveInteger(name: string, raw: string | undefined): number | undefined {
  const value = parseOptionalNumber(name, raw);
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

/** `parseOptionalNumber` over the named process env var. */
export function parseEnvNumber(name: string): number | undefined {
  return parseOptionalNumber(name, new Map(Object.entries(process.env)).get(name));
}

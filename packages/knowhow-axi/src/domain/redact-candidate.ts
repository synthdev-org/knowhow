// Drop-or-redact decision for one capture candidate, BEFORE anything is written to disk (plan R-A, R-B).
// Pure. Reuses the shared `secret-shapes` and `injection-shapes` leaves; results name kinds and never echo matched text.
//  - any non-keyword secret kind (tokens, keys, Authorization/Bearer, URL userinfo, PEM, JWT)  -> DROP
//  - keyword-shaped hit (`password=...`)                                                      -> KEEP with the span replaced + a warning
//  - any injection tripwire hit                                                               -> DROP
// shortcut: heuristics only (spec limit); the human review and the server tripwire on accept are the real controls.
import { detectInjection, stripInvisible } from "@knowhow/injection-shapes";
import { detectSecretKinds, REDACTED, SECRET_SHAPES } from "@knowhow/secret-shapes";

export type Screened =
  | { kind: "drop"; reason: "secret" | "injection"; detail: string[] }
  | { kind: "keep"; title: string; body: string; warning?: string };

const isKeyword = (k: string): boolean => k.startsWith("keyword-");
const KEYWORD_SHAPES = SECRET_SHAPES.filter((s) => isKeyword(s.kind)).map((s) => s.re);
const B64_RUN = /[A-Za-z0-9+/_-]{24,2000}={0,2}/g;

/** Every view of the text a secret could hide in: as-is, lines re-joined (split keys), and decoded base64 runs. */
function views(text: string): string[] {
  const out = [text, text.replace(/\s*[\r\n]+\s*/g, "")];
  for (const run of text.replace(/\s*[\r\n]+\s*/g, "").match(B64_RUN) ?? []) {
    try {
      const decoded = Buffer.from(run.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
      // eslint-disable-next-line no-control-regex -- binary garbage from a non-base64 run is not worth scanning
      if (!/[\u0000-\u0008]/.test(decoded)) out.push(decoded);
    } catch {
      /* not base64 */
    }
  }
  return out;
}

/** Replace every match of a (non-global) shape: re-scan the remainder after each hit, so no `new RegExp` from a variable is needed. */
function redactAll(text: string, re: RegExp): string {
  let out = "";
  let rest = text;
  for (let m = re.exec(rest); m !== null && m[0] !== ""; m = re.exec(rest)) {
    out += rest.slice(0, m.index) + REDACTED;
    rest = rest.slice(m.index + m[0].length);
  }
  return out + rest;
}

const scrub = (text: string): string => KEYWORD_SHAPES.reduce(redactAll, text);

export function screenCandidate(title: string, body: string): Screened {
  const t = stripInvisible(title);
  const b = stripInvisible(body);
  const kinds = new Set<string>();
  for (const v of [...views(t), ...views(b), ...views(`${t}\n${b}`)]) {
    for (const k of detectSecretKinds(v)) kinds.add(k);
  }
  if ([...kinds].some((k) => !isKeyword(k))) return { kind: "drop", reason: "secret", detail: [...kinds].filter((k) => !isKeyword(k)) };

  const injection = new Set([...detectInjection(t).kinds, ...detectInjection(b).kinds, ...detectInjection(`${t}\n${b}`).kinds]);
  if (injection.size > 0) return { kind: "drop", reason: "injection", detail: [...injection] };

  const redacted = { title: scrub(t), body: scrub(b) };
  const changed = redacted.title !== t || redacted.body !== b;
  // Belt and braces: a keyword-shaped span that survives the replacement means the text is not safe to store.
  if (detectSecretKinds(`${redacted.title}\n${redacted.body}`).length > 0) return { kind: "drop", reason: "secret", detail: ["keyword-unredactable"] };
  return { kind: "keep", ...redacted, ...(changed && { warning: "a keyword-shaped secret was found and redacted; check the text before accepting" }) };
}

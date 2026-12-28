// P5-D8: the model reply is untrusted data. Schema, then size, evidence subset, secret tripwire, injection tripwire.
// A rejection names a closed reason and never echoes the text.
import { foldForInjection, injectionLike, stripInvisible } from "@knowhow/injection-shapes";

import { DEFAULT_NOTE_CAPS, validateTitle, type NoteCaps } from "./grammar.js";
import { BELIEF_HEADER_LINE, MAX_BELIEF_EVIDENCE } from "./render-belief.js";
import { NOTE_HEADER_LINE } from "./render-note.js";
import { checkNoSecrets } from "./secret-tripwire.js";

export type BeliefRejectReason = "schema" | "size" | "evidence" | "secret" | "injection";
export type BeliefOutputResult = { ok: true; value: { title: string; body: string; evidenceRefs: string[] } } | { ok: false; reason: BeliefRejectReason };

const no = (reason: BeliefRejectReason): BeliefOutputResult => ({ ok: false, reason });

/** C0 controls except tab, LF and CR, plus DEL and the C1 range. */
function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c <= 8 || c === 0x0b || c === 0x0c || (c >= 0x0e && c <= 0x1f) || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

function bodyRejection(body: string, caps: NoteCaps): BeliefRejectReason | null {
  if (hasControlChar(body)) return "schema";
  return [...body].length > caps.bodyMaxChars || Buffer.byteLength(body, "utf8") > caps.bodyMaxBytes ? "size" : null;
}

/** The reply as a plain object, or the rejection. A string is parsed (bounded by the body cap). */
function replyObject(raw: unknown, caps: NoteCaps): Record<string, unknown> | BeliefOutputResult {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length > caps.bodyMaxBytes * 2) return no("size");
    try { obj = JSON.parse(raw); } catch { return no("schema"); }
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return no("schema");
  return obj as Record<string, unknown>;
}

const isRejection = (v: Record<string, unknown> | BeliefOutputResult): v is BeliefOutputResult => v.ok === false;

/** Shape of the reply: only title/body/evidence, a non-empty body and a non-empty string-only evidence list. */
function shapeOk(o: Record<string, unknown>): o is { body: string; evidence: string[]; title?: unknown } {
  if (Object.keys(o).some((k) => k !== "title" && k !== "body" && k !== "evidence")) return false;
  return typeof o.body === "string" && o.body.trim() !== "" && Array.isArray(o.evidence) && o.evidence.length > 0 && o.evidence.every((e) => typeof e === "string");
}

/** Invisible characters, a forged header line or an injection shape: the body is fenced at render, but the tripwire still refuses it. */
function injectionRejected(text: string): boolean {
  if (stripInvisible(text) !== text || text.includes(NOTE_HEADER_LINE) || text.includes(BELIEF_HEADER_LINE)) return true;
  return injectionLike(text) || injectionLike(foldForInjection(text));
}

/** `allowedRefs` are the group's input notes: the only refs the reply may cite. */
export function validateBeliefOutput(raw: unknown, allowedRefs: ReadonlySet<string>, caps: NoteCaps = DEFAULT_NOTE_CAPS): BeliefOutputResult {
  const o = replyObject(raw, caps);
  if (isRejection(o)) return o;
  if (!shapeOk(o)) return no("schema");
  const title = validateTitle(o.title);
  if (!title.ok) return no("schema");
  const bad = bodyRejection(o.body, caps);
  if (bad !== null) return no(bad);
  const refs = [...new Set(o.evidence)];
  if (refs.length > MAX_BELIEF_EVIDENCE) return no("size");
  if (!refs.every((r) => allowedRefs.has(r))) return no("evidence");
  if (!checkNoSecrets({ title: title.value, body: o.body }).ok) return no("secret");
  if (injectionRejected(`${title.value}\n${o.body}`)) return no("injection");
  return { ok: true, value: { title: title.value, body: o.body, evidenceRefs: refs.sort() } };
}

// Hand-rolled, dependency-free, structurally XXE-immune XML text extractor for untrusted build
// manifests (`pom.xml` today — docs/plans/plan-extend-graph.md Phase 9; `.csproj` reuses this
// unmodified per that phase's own text, "Phase 11 imports and calls this same function unmodified
// — it does not write its own DOCTYPE-rejection logic").
//
// DELIBERATE DESIGN CHOICE, stated rather than left implicit: rather than pulling in a
// third-party XML library and configuring it to disable DTD/external-entity support (and trusting
// that configuration surface never regresses on a future dependency bump), this parser has ZERO
// concept of DOCTYPE/ENTITY/external-subset processing at all — there is no code path anywhere in
// this file that could ever resolve an external entity, read a file, or make a network call
// (confirmed by this file's own lack of any `node:fs`/`node:http`/`node:https` import), mirroring
// `tree-sitter-code-parser.ts`'s own zero-code-execution-surface guarantee for source files.
// `parseManifestXmlSafely` additionally rejects any input containing a `<!DOCTYPE`/`<!ENTITY`
// declaration up front, before attempting to parse anything, as defense-in-depth (a well-formed
// manifest never needs one) and to give a probable-exploitation-attempt a distinct, loud failure
// mode (`manifest-xxe-rejected`, logged by the call site — this file does no logging of its own)
// rather than a generic parse failure.
//
// Deliberately minimal for what `pom.xml`/`.csproj` actually need: element nesting, attributes,
// and per-element direct text content. No namespace semantics beyond treating a prefixed tag name
// (`ns:tag`) as one opaque string — neither manifest format uses namespaces on the elements this
// workstream reads (`dependency`/`groupId`/`artifactId`, `PackageReference`/`ProjectReference`).
//
// Size-bounding is this file's caller's job (`manifest-size-guard.ts`'s `checkManifestSizeCap`,
// applied BEFORE calling this function) and hang-bounding is the caller's worker-thread watchdog's
// job (docs/plans/plan-extend-graph.md Phase 9's guard (3)) — this parser does not re-implement
// either; its own `MAX_ELEMENT_DEPTH` below is a narrower, cheap, independent safety net against a
// JS call-stack overflow specifically, not a substitute for either of those two guards.

export class ManifestXmlRejectedError extends Error {
  constructor(public readonly reason: "doctype" | "malformed") {
    super(`manifest XML rejected: ${reason}`);
    this.name = "ManifestXmlRejectedError";
  }
}

export interface SafeXmlElement {
  tag: string;
  attributes: Record<string, string>;
  children: SafeXmlElement[];
  /** Concatenated direct text content (CDATA sections included, verbatim) — text belonging to a
   *  nested child element is NOT included here, only in that child's own `text`. */
  text: string;
}

const DOCTYPE_OR_ENTITY_PATTERN = /<!\s*(DOCTYPE|ENTITY)\b/i;

const PREDEFINED_XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  apos: "'",
  quot: '"',
};

/** Decodes ONLY the five predefined XML entities — never a DTD-declared custom entity (this
 *  parser has no DTD concept at all, and DOCTYPE is rejected outright before this ever runs) and
 *  never a numeric character reference (`&#65;`/`&#x41;`) — intentionally narrower than full XML
 *  entity decoding, since dependency-coordinate text (group/artifact ids, versions, paths) never
 *  legitimately needs either. An unrecognized `&...;` sequence is left completely literal, never
 *  silently dropped or misinterpreted. */
function decodeXmlText(raw: string): string {
  return raw.replace(/&([a-zA-Z]+);/g, (whole, name: string) => PREDEFINED_XML_ENTITIES[name] ?? whole);
}

/** Recursion-depth guard — defense-in-depth against a JS call-stack overflow from adversarially
 *  deep element nesting, independent of (and in addition to) the size-cap/worker-watchdog guards
 *  named above. Generous — a real manifest never nests anywhere close to this deep. */
const MAX_ELEMENT_DEPTH = 500;

const NAME_PATTERN = /^[:A-Za-z_][-.:\w]*/;

interface Cursor {
  pos: number;
}

function skipWhitespace(s: string, c: Cursor): void {
  while (c.pos < s.length && /\s/.test(s[c.pos]!)) c.pos++;
}

/** Skips whitespace, an XML declaration (`<?xml ...?>`), a processing instruction, or a comment —
 *  anything that can legally appear before/between real elements but isn't one. */
function skipNonElementNoise(s: string, c: Cursor): void {
  for (;;) {
    skipWhitespace(s, c);
    if (s.startsWith("<?", c.pos)) {
      const end = s.indexOf("?>", c.pos + 2);
      if (end === -1) throw new ManifestXmlRejectedError("malformed");
      c.pos = end + 2;
      continue;
    }
    if (s.startsWith("<!--", c.pos)) {
      const end = s.indexOf("-->", c.pos + 4);
      if (end === -1) throw new ManifestXmlRejectedError("malformed");
      c.pos = end + 3;
      continue;
    }
    break;
  }
}

function readName(s: string, c: Cursor): string | undefined {
  const match = NAME_PATTERN.exec(s.slice(c.pos));
  if (!match) return undefined;
  const name = match[0];
  c.pos += name.length;
  return name;
}

function parseAttributes(s: string, c: Cursor): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (;;) {
    skipWhitespace(s, c);
    if (c.pos >= s.length || s[c.pos] === ">" || s.startsWith("/>", c.pos)) return attributes;
    const name = readName(s, c);
    if (!name) throw new ManifestXmlRejectedError("malformed");
    skipWhitespace(s, c);
    if (s[c.pos] !== "=") throw new ManifestXmlRejectedError("malformed");
    c.pos++;
    skipWhitespace(s, c);
    const quote = s[c.pos];
    if (quote !== '"' && quote !== "'") throw new ManifestXmlRejectedError("malformed");
    c.pos++;
    const end = s.indexOf(quote, c.pos);
    if (end === -1) throw new ManifestXmlRejectedError("malformed");
    attributes[name] = decodeXmlText(s.slice(c.pos, end));
    c.pos = end + 1;
  }
}

/** Advances past `open ... close` (e.g. a comment or PI); returns the inner text. */
function readDelimited(s: string, c: Cursor, open: string, close: string): string {
  const end = s.indexOf(close, c.pos + open.length);
  if (end === -1) throw new ManifestXmlRejectedError("malformed");
  const inner = s.slice(c.pos + open.length, end);
  c.pos = end + close.length;
  return inner;
}

function readCloseTag(s: string, c: Cursor, tagName: string): void {
  c.pos += 2;
  const closeName = readName(s, c);
  skipWhitespace(s, c);
  if (s[c.pos] !== ">") throw new ManifestXmlRejectedError("malformed");
  c.pos++;
  if (closeName !== tagName) throw new ManifestXmlRejectedError("malformed");
}

function readPlainText(s: string, c: Cursor): string {
  const nextLt = s.indexOf("<", c.pos);
  const textEnd = nextLt === -1 ? s.length : nextLt;
  const text = decodeXmlText(s.slice(c.pos, textEnd));
  c.pos = textEnd;
  if (nextLt === -1) throw new ManifestXmlRejectedError("malformed"); // ran off the end mid-content
  return text;
}

function parseContent(
  s: string,
  c: Cursor,
  depth: number,
  tagName: string,
): { children: SafeXmlElement[]; text: string } {
  const children: SafeXmlElement[] = [];
  const textParts: string[] = [];
  for (;;) {
    if (c.pos >= s.length) throw new ManifestXmlRejectedError("malformed"); // unclosed tag
    if (s.startsWith("</", c.pos)) {
      readCloseTag(s, c, tagName);
      return { children, text: textParts.join("") };
    }
    if (s.startsWith("<!--", c.pos)) readDelimited(s, c, "<!--", "-->");
    else if (s.startsWith("<![CDATA[", c.pos)) {
      textParts.push(readDelimited(s, c, "<![CDATA[", "]]>")); // CDATA content is literal — never entity-decoded
    } else if (s.startsWith("<?", c.pos)) readDelimited(s, c, "<?", "?>");
    else if (s[c.pos] === "<") {
      const child = parseElement(s, c, depth + 1);
      if (!child) throw new ManifestXmlRejectedError("malformed");
      children.push(child);
    } else textParts.push(readPlainText(s, c));
  }
}

function parseElement(s: string, c: Cursor, depth: number): SafeXmlElement | undefined {
  if (depth > MAX_ELEMENT_DEPTH) throw new ManifestXmlRejectedError("malformed");
  skipNonElementNoise(s, c);
  if (s[c.pos] !== "<") return undefined;
  c.pos++;
  const tagName = readName(s, c);
  if (!tagName) throw new ManifestXmlRejectedError("malformed");
  const attributes = parseAttributes(s, c);
  skipWhitespace(s, c);

  if (s.startsWith("/>", c.pos)) {
    c.pos += 2;
    return { tag: tagName, attributes, children: [], text: "" };
  }
  if (s[c.pos] !== ">") throw new ManifestXmlRejectedError("malformed");
  c.pos++;

  const { children, text } = parseContent(s, c, depth, tagName);
  return { tag: tagName, attributes, children, text };
}

/**
 * Parses `content` (already passed through `checkManifestSizeCap` by the caller) into a plain
 * element tree. Throws `ManifestXmlRejectedError("doctype")` for a `<!DOCTYPE`/`<!ENTITY`
 * declaration — checked up front, before any parsing is attempted — or
 * `ManifestXmlRejectedError("malformed")` for XML this parser can't make sense of (an unclosed
 * tag, a mismatched end tag, adversarially deep nesting). Never resolves an external entity, a
 * DTD, or performs any I/O.
 */
export function parseManifestXmlSafely(content: string): SafeXmlElement {
  if (DOCTYPE_OR_ENTITY_PATTERN.test(content)) {
    throw new ManifestXmlRejectedError("doctype");
  }
  const cursor: Cursor = { pos: 0 };
  const root = parseElement(content, cursor, 0);
  if (!root) throw new ManifestXmlRejectedError("malformed");
  return root;
}

// -- Small, generic tree-navigation helpers, shared by every consumer of the parsed shape above --

export function findChild(element: SafeXmlElement, tag: string): SafeXmlElement | undefined {
  return element.children.find((child) => child.tag === tag);
}

export function findChildren(element: SafeXmlElement, tag: string): SafeXmlElement[] {
  return element.children.filter((child) => child.tag === tag);
}

export function childText(element: SafeXmlElement, tag: string): string | undefined {
  return findChild(element, tag)?.text.trim();
}

/** Depth-first, every descendant matching `tag` at any nesting level (not just direct children) —
 *  used to find every `<dependency>` element regardless of whether it's nested directly under
 *  `<dependencies>` or under `<dependencyManagement><dependencies>`. */
export function findDescendants(element: SafeXmlElement, tag: string): SafeXmlElement[] {
  const result: SafeXmlElement[] = [];
  for (const child of element.children) {
    if (child.tag === tag) result.push(child);
    result.push(...findDescendants(child, tag));
  }
  return result;
}

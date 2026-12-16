// The parts of Notion's page markdown the walk reads: child `<page>` /
// `<database>` tags and `<unknown>` placeholders.
import { ConnectorError } from "@knowhow/connectors-runtime";

const ATTRIBUTES = String.raw`(?:\s+[\w-]+="[^"]*")*`;
const CHILD_TAG = new RegExp(String.raw`(?<!\\)<(page|database)(?=[\s/>])(${ATTRIBUTES})`, "g");
const UNKNOWN_TAG = new RegExp(String.raw`<unknown${ATTRIBUTES}\s*/?>(?:</unknown>)?`, "g");
const FENCED_CODE = /^[\t ]*(`{3,})[^\n]*\n[\s\S]*?^[\t ]*\1[\t ]*$/gm;
const INLINE_CODE = /(?<!\\)`[^`\n]*`/g;

/** Notion writes ids with and without dashes; compare them in one form. */
export function normalizeId(id: string): string {
  return id.replaceAll("-", "").toLowerCase();
}

export interface ChildRef {
  readonly kind: "page" | "db";
  readonly id: string;
}

/** Reads tags everywhere, code included: fences inside code cannot be paired reliably, and skipping a
 *  real child would let the sweep delete it. The walk's parent check rejects literal tags' targets. */
export function childRefs(markdown: string): ChildRef[] {
  const refs: ChildRef[] = [];
  for (const [, tag, attributes] of markdown.matchAll(CHILD_TAG)) {
    const url = /\surl="([^"?#]*)/.exec(attributes ?? "")?.[1] ?? "";
    const id = /[0-9a-f]{32}$/.exec(normalizeId(url))?.[0];
    if (id) refs.push({ kind: tag === "page" ? "page" : "db", id });
  }
  // An unreadable tag outside code may be a real child. A bare `<page>` names nothing, so it is text.
  const prose = markdown.replace(FENCED_CODE, "").replace(INLINE_CODE, "");
  for (const [, tag, attributes] of prose.matchAll(CHILD_TAG)) {
    const url = /\surl="([^"?#]*)/.exec(attributes ?? "")?.[1] ?? "";
    if (attributes && !/[0-9a-f]{32}$/.test(normalizeId(url))) {
      throw new ConnectorError("permanent", `notion connector: <${tag}> tag without a readable id`);
    }
  }
  return refs;
}

/** Notion signs hosted file URLs afresh on every read, which would change the content hash every sweep. */
export function stripUrlSignatures(markdown: string): string {
  return markdown.replace(/(https:\/\/[^\s"'<>()?]+)\?[^\s"'<>()]*(?:X-Amz-Signature|expirationTimestamp)=[^\s"'<>()]*/g, "$1");
}

/** Puts a fetched block where its placeholder is, or at the end when none names it. */
export function spliceUnknownBlock(markdown: string, blockId: string, content: string): string {
  let spliced = false;
  const result = markdown.replace(UNKNOWN_TAG, (tag) => {
    const anchor = /\surl="[^"]*#([^"]*)"/.exec(tag)?.[1];
    if (spliced || anchor === undefined || normalizeId(anchor) !== normalizeId(blockId)) return tag;
    spliced = true;
    return content;
  });
  return spliced ? result : `${markdown}\n${content}`;
}

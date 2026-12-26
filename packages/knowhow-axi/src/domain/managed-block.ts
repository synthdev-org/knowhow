// Pure edit of one clearly delimited block inside a text file the user owns (AGENTS.md, a Cursor rule). Everything
// outside the markers is never touched. A file with a lone or reversed marker is treated as "no block" for reads and
// refused for writes (InvalidBlockError) so we never guess where the user's content starts.
export const BLOCK_BEGIN = "<!-- knowhow-axi:begin (managed by `knowhow-axi`; edits inside are overwritten) -->";
export const BLOCK_END = "<!-- knowhow-axi:end -->";

export class InvalidBlockError extends Error {
  constructor() {
    super("found an unpaired knowhow-axi marker; refusing to edit the file");
    this.name = "InvalidBlockError";
  }
}

const BEGIN_PREFIX = "<!-- knowhow-axi:begin";

function locate(text: string): { start: number; end: number } | undefined {
  const start = text.indexOf(BEGIN_PREFIX);
  const endAt = text.indexOf(BLOCK_END);
  if (start === -1 && endAt === -1) return undefined;
  if (start === -1 || endAt < start || text.indexOf(BEGIN_PREFIX, start + 1) !== -1 || text.indexOf(BLOCK_END, endAt + 1) !== -1) throw new InvalidBlockError();
  return { start, end: endAt + BLOCK_END.length };
}

const wrap = (body: string): string => `${BLOCK_BEGIN}\n${body.trim()}\n${BLOCK_END}`;

export const hasBlock = (text: string): boolean => {
  try {
    return locate(text) !== undefined;
  } catch {
    return false;
  }
};

/** Replaces the block in place, or appends it (blank-line separated) when absent. Same input, same output. */
export function upsertBlock(text: string, body: string): string {
  const at = locate(text);
  if (at !== undefined) return text.slice(0, at.start) + wrap(body) + text.slice(at.end);
  const sep = text.length === 0 ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return `${text}${sep}${wrap(body)}\n`;
}

/** Removes the block and the blank line we added before it; text without a block is returned unchanged. */
export function removeBlock(text: string): string {
  const at = locate(text);
  if (at === undefined) return text;
  const before = text.slice(0, at.start).replace(/\n+$/, "");
  const after = text.slice(at.end).replace(/^\n+/, "");
  return before === "" ? after : after === "" ? `${before}\n` : `${before}\n\n${after}`;
}

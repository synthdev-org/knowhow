// The cursor carries the whole walk: what is still queued and what was already
// done. Plain JSON; the runtime treats it as opaque.

/** `from` is the page or data source that listed the target; only the root has none. */
export type Task =
  | { readonly kind: "page" | "db"; readonly id: string; readonly from?: string }
  | {
      readonly kind: "ds";
      readonly id: string;
      readonly root?: boolean;
      /** Notion's `start_cursor` within the current query. */
      readonly start?: string;
      /** Lower `created_time` bound of the current window (past the 10,000 result limit). */
      readonly since?: string;
      /** Results seen in the current window. */
      readonly count?: number;
      readonly incomplete?: boolean;
    };

export interface WalkState {
  readonly queue: Task[];
  readonly visited: string[];
}

/** A finished walk carries no state, so feeding it back walks from the root again. */
export const TERMINAL_CURSOR = "{}";

export function decodeCursor(cursor: string | null, root: Task): WalkState {
  if (cursor === null || cursor === TERMINAL_CURSOR) return { queue: [root], visited: [] };

  let parsed: Partial<WalkState> | null;
  try {
    parsed = JSON.parse(cursor) as Partial<WalkState> | null;
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed?.queue) || !Array.isArray(parsed.visited)) {
    throw new Error("notion connector: malformed cursor");
  }
  return { queue: parsed.queue, visited: parsed.visited };
}

export function encodeCursor(state: WalkState): string {
  return JSON.stringify(state);
}

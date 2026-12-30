/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// #lizard forgives global
// ListNotes (R23): index metadata only, never bodies. `mine` is the caller's namespace, `team` is tenant-wide.
import { InvalidNoteCursorError, type GroupMembership, type NoteCatalog, type NoteCatalogItem } from "../domain/ports.js";
import { fail, ok, type NoteVisibility, type Result } from "../domain/types.js";
import { DEFAULT_NOTES_LIMITS, type NotesLimits } from "./config.js";

export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 100;

export interface ListNotesInput {
  tenantId: string;
  authorUuid: string;
  scope?: "mine" | "team";
  limit?: number;
  cursor?: string;
}

export interface NoteListItem {
  id: string;
  key: string;
  title: string;
  author: string;
  updatedAt: string;
  visibility: NoteVisibility;
  /** Set iff `group`. */
  groupId?: string;
  /** The group's name, only when the CALLER is currently in that group (an author who left sees the id alone). */
  groupName?: string;
}

export interface NoteListing {
  countTotal: number;
  countMine: number;
  capTenant: number;
  capAuthor: number;
  items: NoteListItem[];
  hasMore: boolean;
  cursor?: string;
  visibilityFloor: "internal";
}

const validLimit = (n: number): boolean => Number.isInteger(n) && n >= 1 && n <= MAX_LIST_LIMIT;

function toListItem(i: NoteCatalogItem, names: Map<string, string>): NoteListItem {
  const slash = i.sourceId.indexOf("/");
  const name = i.groupId === undefined ? undefined : names.get(i.groupId);
  return {
    id: i.sourceId,
    key: i.sourceId.slice(slash + 1),
    title: i.title,
    author: i.sourceId.slice(0, slash),
    updatedAt: i.updatedAt,
    visibility: i.visibility,
    ...(i.groupId !== undefined && { groupId: i.groupId }),
    ...(name !== undefined && { groupName: name }),
  };
}

export class ListNotes {
  constructor(private readonly deps: { catalog: NoteCatalog; limits?: NotesLimits; groups?: Pick<GroupMembership, "groupsOf"> }) {}

  async execute(input: ListNotesInput): Promise<Result<NoteListing>> {
    const limits = this.deps.limits ?? DEFAULT_NOTES_LIMITS;
    const scope = input.scope ?? "mine";
    const limit = input.limit ?? DEFAULT_LIST_LIMIT;
    if (!validLimit(limit)) return fail({ kind: "validation", field: "limit", message: `limit must be an integer from 1 to ${MAX_LIST_LIMIT}` });
    try {
      const [countTotal, countMine, page] = await this.fetchPage(input, scope, limit);
      const names = await this.namesFor(page.items, input);
      const items = page.items.slice(0, limit).map((i) => toListItem(i, names));
      return ok({
        countTotal,
        countMine,
        capTenant: limits.tenantCap,
        capAuthor: limits.authorCap,
        items,
        hasMore: page.hasMore,
        ...(page.cursor !== undefined && { cursor: page.cursor }),
        visibilityFloor: "internal",
      });
    } catch (error) {
      if (error instanceof InvalidNoteCursorError) return fail({ kind: "validation", field: "cursor", message: "cursor is not valid" });
      return fail({ kind: "unavailable", retryAfterS: limits.retryAfterS, retryable: true });
    }
  }

  private async namesFor(items: NoteCatalogItem[], input: ListNotesInput): Promise<Map<string, string>> {
    return items.some((i) => i.visibility === "group") ? this.ownGroupNames(input) : new Map<string, string>();
  }

  private fetchPage(input: ListNotesInput, scope: string, limit: number) {
    const { catalog } = this.deps;
    return Promise.all([
      catalog.countVisible(input.tenantId, input.authorUuid),
      catalog.countVisible(input.tenantId, input.authorUuid, input.authorUuid),
      catalog.list(input.tenantId, {
        viewer: input.authorUuid,
        ...(scope === "mine" && { authorUuid: input.authorUuid }),
        order: "newest",
        limit,
        ...(input.cursor !== undefined && { cursor: input.cursor }),
      }),
    ]);
  }

  /** The caller's own groups by id; a lookup failure just leaves names off (ids still show). */
  private async ownGroupNames(input: ListNotesInput): Promise<Map<string, string>> {
    try {
      return new Map((await this.deps.groups?.groupsOf(input.tenantId, input.authorUuid) ?? []).map((g) => [g.id, g.name]));
    } catch {
      return new Map();
    }
  }
}

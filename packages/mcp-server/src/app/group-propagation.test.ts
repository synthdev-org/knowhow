// plan-memory-groups.md G3, G2-review finding f: how `Principal.groupIds` reaches the QueryContext in EVERY read handler. Each handler is called with a
// principal that carries groups and a port that records the QueryContext it receives; the group set must arrive as `viewerGroups` (and the viewer as
// `user:<memberId>`), and a principal WITHOUT a member id (api_key, oauth, wiki) must arrive with no viewer and no groups even if a group list is
// smuggled onto it. The graph resource goes through handleRelatedTool, so it is covered by the same path. A wire query_context can never set them
// (query-context.test.ts rejects the keys).
import type { QueryContext } from "@knowhow/search";
import { NOT_FOUND } from "@knowhow/search";
import { describe, expect, it } from "vitest";

import { handleFetchTool } from "./fetch-tool.js";
import { handleGraphResource } from "./resources.js";
import { handleRelatedTool } from "./related-tool.js";
import { handleSearchTool } from "./search-tool.js";
import type { ResolvedIdentityForQuery } from "../domain/query-context.js";

const G1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const G2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const member: ResolvedIdentityForQuery = { tenantId: "t1", accessLevel: "public", memberId: "m1", groupIds: [G1, G2], displayName: "k", memoryWrite: false };
const noMember = { tenantId: "t1", accessLevel: "internal", groupIds: [G1] } as ResolvedIdentityForQuery;

async function capture(call: (identity: ResolvedIdentityForQuery, seen: QueryContext[]) => Promise<unknown>, identity: ResolvedIdentityForQuery): Promise<QueryContext> {
  const seen: QueryContext[] = [];
  await call(identity, seen).catch(() => undefined); // an empty fake result may map to NOT_FOUND; only the context matters
  expect(seen).toHaveLength(1);
  return seen[0]!;
}

const search = (identity: ResolvedIdentityForQuery, seen: QueryContext[]) =>
  handleSearchTool({ query: "x" }, identity, { search: { execute: async (_q: unknown, ctx: QueryContext) => (seen.push(ctx), { items: [], hasMore: false } as never) }, compactFactContextEnabled: false } as never);
const fetchRef = (identity: ResolvedIdentityForQuery, seen: QueryContext[]) =>
  handleFetchTool({ ref: "doc:11111111-1111-4111-8111-111111111111" }, identity, { getRef: { execute: async (_r: unknown, ctx: QueryContext) => (seen.push(ctx), NOT_FOUND as never) }, compactFactContextEnabled: false } as never);
const related = (identity: ResolvedIdentityForQuery, seen: QueryContext[]) =>
  handleRelatedTool({ entity_ref: "entity:11111111-1111-4111-8111-111111111111" }, identity, { getRelated: { execute: async (_r: unknown, _t: unknown, _d: unknown, _f: unknown, ctx: QueryContext) => (seen.push(ctx), { kind: "NotFound" } as never) }, compactFactContextEnabled: false } as never);
const graph = (identity: ResolvedIdentityForQuery, seen: QueryContext[]) =>
  handleGraphResource("entity:11111111-1111-4111-8111-111111111111", identity, { getRelated: { execute: async (_r: unknown, _t: unknown, _d: unknown, _f: unknown, ctx: QueryContext) => (seen.push(ctx), { kind: "NotFound" } as never) }, compactFactContextEnabled: false } as never);

describe.each([["knowhow_search", search], ["knowhow_fetch", fetchRef], ["knowhow_related", related], ["knowhow://graph resource", graph]] as const)("%s", (_name, call) => {
  it("carries the principal's live groups as viewerGroups and the member as the viewer", async () => {
    const ctx = await capture(call, member);
    expect(ctx.viewer).toBe("user:m1");
    expect(ctx.viewerGroups).toEqual([G1, G2]);
    expect(ctx.accessLevel).toBe("public"); // a member key is public-level: the sensitivity gate is separate from the audience gate
  });
  it("a principal with no member id has no viewer and no groups, even with a group list attached", async () => {
    const ctx = await capture(call, noMember);
    expect(ctx.viewer ?? null).toBeNull();
    expect(ctx.viewerGroups ?? []).toEqual([]);
  });
  it("a member with no groups gets an empty set, not undefined behaviour", async () => {
    const ctx = await capture(call, { ...member, groupIds: undefined });
    expect(ctx.viewerGroups ?? []).toEqual([]);
  });
  it("a wire query_context can never set the viewer or groups", async () => {
    if (call === graph) return; // the graph resource takes no wire context
    const seen: QueryContext[] = [];
    const run = call === search ? handleSearchTool({ query: "x", query_context: { groups: [G1] } as never }, member, { search: { execute: async (_q: unknown, ctx: QueryContext) => (seen.push(ctx), {} as never) }, compactFactContextEnabled: false } as never) : call === fetchRef ? handleFetchTool({ ref: "doc:11111111-1111-4111-8111-111111111111", query_context: { groups: [G1] } as never }, member, { getRef: { execute: async () => NOT_FOUND as never }, compactFactContextEnabled: false } as never) : handleRelatedTool({ entity_ref: "entity:11111111-1111-4111-8111-111111111111", query_context: { groups: [G1] } as never }, member, { getRelated: { execute: async () => NOT_FOUND as never }, compactFactContextEnabled: false } as never);
    await expect(run).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(seen).toHaveLength(0);
  });
});

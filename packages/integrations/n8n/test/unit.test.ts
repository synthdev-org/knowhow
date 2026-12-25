import { beforeEach, describe, expect, it, vi } from "vitest";

const client = { search: vi.fn(), fetch: vi.fn(), remember: vi.fn() };
const createClient = vi.fn((_o: unknown) => client);
vi.mock("@knowhow/client", () => ({ createClient: (o: unknown) => createClient(o) }));

import { KnowhowApi } from "../credentials/KnowhowApi.credentials";
import { Knowhow } from "../nodes/Knowhow/Knowhow.node";
import { ctx } from "./helpers";

const cred = { baseUrl: "http://localhost:3600/mcp", apiKey: "k", notesUrl: "", notesKey: "" };
const run = (params: Record<string, unknown>[], c = cred, cof = false) => new Knowhow().execute.call(ctx(c, params, cof));

beforeEach(() => vi.clearAllMocks());

describe("Knowhow node", () => {
  it("describes three operations and a credential type", () => {
    const d = new Knowhow().description;
    const op = d.properties.find((p) => p.name === "operation")!;
    expect((op.options as { value: string }[]).map((o) => o.value)).toEqual(["search", "fetch", "remember"]);
    expect(d.credentials?.[0]?.name).toBe(new KnowhowApi().name);
    expect(new KnowhowApi().properties.find((p) => p.name === "apiKey")?.typeOptions).toEqual({ password: true });
  });

  it("search emits one item per result and passes scopes, dropping empty optional creds", async () => {
    client.search.mockResolvedValue({ results: [{ ref: "doc:a" }, { ref: "doc:b" }], has_more: false, next_cursor: null });
    const [out] = await run([{ operation: "search", query: "q", limit: 5, scopes: "project:x, group:y," }]);
    expect(out!.map((i) => i.json.ref)).toEqual(["doc:a", "doc:b"]);
    expect(out![1]!.pairedItem).toEqual({ item: 0 });
    expect(client.search).toHaveBeenCalledWith({ query: "q", limit: 5, query_context: { scopes: ["project:x", "group:y"] } });
    expect(createClient).toHaveBeenCalledWith({ baseUrl: cred.baseUrl, apiKey: "k", notesUrl: undefined, notesKey: undefined });
  });

  it("search keeps per-item flags, adds evidence/paging/untrusted, and emits one item on zero hits", async () => {
    client.search.mockResolvedValue({ results: [{ ref: "doc:a", injection_suspected: true }], evidence: { level: "weak", reasons: [] }, in_scope_count: 1, has_more: true, next_cursor: "c2" });
    const [out] = await run([{ operation: "search", query: "q", cursor: "c1" }]);
    expect(out![0]!.json).toMatchObject({ injection_suspected: true, evidence: { level: "weak" }, in_scope_count: 1, has_more: true, next_cursor: "c2", untrusted: true });
    expect(client.search).toHaveBeenCalledWith(expect.objectContaining({ cursor: "c1" }));
    client.search.mockResolvedValue({ results: [], evidence: { level: "none", reasons: [] }, has_more: false, next_cursor: null });
    const [none] = await run([{ operation: "search", query: "q" }]);
    expect(none).toHaveLength(1);
    expect(none![0]!.json).toMatchObject({ evidence: { level: "none" }, untrusted: true });
  });

  it("fetch returns the document", async () => {
    client.fetch.mockResolvedValue({ ref: "doc:a", content: "full" });
    const [out] = await run([{ operation: "fetch", ref: "doc:a" }]);
    expect(out![0]!.json.content).toBe("full");
  });

  it("remember sends optional fields only when set", async () => {
    client.remember.mockResolvedValue({ status: "accepted", key: "a/b" });
    await run([{ operation: "remember", key: "a/b", title: "T", body: "B", repo: "", tags: "x, y" }], { ...cred, notesUrl: "http://localhost:3680", notesKey: "nk" });
    expect(client.remember).toHaveBeenCalledWith("a/b", { title: "T", body: "B", tags: ["x", "y"] });
    expect(createClient).toHaveBeenCalledWith(expect.objectContaining({ notesUrl: "http://localhost:3680", notesKey: "nk" }));
  });

  it("throws a NodeOperationError, or emits an error item with continueOnFail", async () => {
    client.fetch.mockRejectedValue(new Error("NOT_FOUND"));
    await expect(run([{ operation: "fetch", ref: "doc:a" }])).rejects.toThrow("NOT_FOUND");
    const [out] = await run([{ operation: "fetch", ref: "doc:a" }, { operation: "fetch", ref: "doc:b" }], cred, true);
    expect(out).toHaveLength(2);
    expect(out![0]!.json.error).toBe("NOT_FOUND");
  });
});

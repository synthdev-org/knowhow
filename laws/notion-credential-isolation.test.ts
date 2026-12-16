// N8: with several tenants and instances sharing container keys, a request only ever carries the token of its own
// tenant's instance. Each token is its own workspace, so every id in a request has exactly one rightful token.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { fullRun, Notion, seed, World, type Request } from "./support/notion-world.ts";

const INSTANCES = [
  { tenantId: "t-1", connectorInstance: "main", containerKey: "docs", token: "ntn_t1_main" },
  { tenantId: "t-2", connectorInstance: "main", containerKey: "docs", token: "ntn_t2_main" },
  { tenantId: "t-1", connectorInstance: "other", containerKey: "wiki", token: "ntn_t1_other" },
  { tenantId: "t-2", connectorInstance: "other", containerKey: "wiki", token: "ntn_t2_other" },
];

function build() {
  const seeds = INSTANCES.map((_, i) => seed(new World(i + 1)));
  const notion = new Notion(new Map(INSTANCES.map((x, i) => [x.token, seeds[i]!.world])));
  const connector = notion.connector(
    INSTANCES.map((x, i) => ({
      tenantId: x.tenantId,
      connectorInstance: x.connectorInstance,
      apiToken: x.token,
      containers: [{ containerKey: x.containerKey, rootId: seeds[i]!.pageRoot.id, rootType: "page" as const }],
    })),
  );
  return { seeds, notion, connector };
}

class NotionCredentialIsolationLaw extends Law {
  w = build();
  violations: string[] = [];

  given() {
    this.w = build();
    this.violations = [];
  }

  private async run(i: number, limit: number) {
    const x = INSTANCES[i]!;
    const run = await fullRun(this.w.connector, x.containerKey, limit, x.tenantId);
    if (run.error) this.violations.push(`${x.tenantId}/${x.containerKey}: ${String(run.error)}`);
    for (const doc of run.docs) if (!this.w.seeds[i]!.world.get(doc.sourceId)) this.violations.push(`${x.tenantId}/${x.containerKey} got another workspace's page`);
  }

  private stray(requests: Request[]): string[] {
    return requests
      .filter((r) => !this.w.notion.worlds.get(r.token)?.get(r.path.split("/")[3]!))
      .map((r) => `${r.token} on ${r.path}`);
  }

  actions() {
    const i = Gen.int(0, INSTANCES.length - 1);
    return [
      action("run", { i, limit: Gen.int(1, 5) }, async ({ i, limit }) => {
        const from = this.w.notion.requests.length;
        await this.run(i, limit);
        const wrong = this.w.notion.requests.slice(from).filter((r) => r.token !== INSTANCES[i]!.token);
        if (wrong.length > 0) this.violations.push(`run of ${INSTANCES[i]!.token} used ${wrong[0]!.token}`);
      }),
      action("concurrentRuns", { i, j: i }, async ({ i, j }) => { await Promise.all([this.run(i, 2), this.run(j, 3)]); }),
      action("addPage", { i }, ({ i }) => { const s = this.w.seeds[i]!; s.world.page(s.pageRoot.id); }),
      // an unknown tenant/container pair must reach no workspace at all
      action("unknownContainer", { tenantId: Gen.choice(["t-1", "t-3"]), key: Gen.choice(["nope", "docs "]) }, async ({ tenantId, key }) => {
        const from = this.w.notion.requests.length;
        const run = await fullRun(this.w.connector, key, 5, tenantId);
        if (!run.error || this.w.notion.requests.length !== from) this.violations.push(`${tenantId}/${key} was served`);
      }),
    ];
  }

  override runs() {
    return 100;
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
    const stray = this.stray(this.w.notion.requests);
    c.verify(stray.length === 0, `token used outside its workspace: ${stray.slice(0, 3)}`);
  }
}

lawTest(() => new NotionCredentialIsolationLaw());

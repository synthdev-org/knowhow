// N7: no request can change Notion (only GET and data source query), and no 60-second window holds more than 180
// requests of one connection, also when containers that share a token sync at the same time.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { fullRun, Notion, rootConfig, seed, TENANT, TOKEN, worldActions, type FaultType } from "./support/notion-world.ts";

function big() {
  const s = seed();
  for (let i = 0; i < 35; i++) s.world.page(s.pageRoot.id);
  return s;
}

class NotionReadOnlyAndPoliteLaw extends Law {
  s = big();
  notion = new Notion(new Map([[TOKEN, this.s.world]]));
  connector = this.build();

  given() {
    this.s = big();
    this.notion = new Notion(new Map([[TOKEN, this.s.world]]));
    this.connector = this.build();
  }

  /** Two instances on one connection: Notion counts their requests together. */
  private build() {
    const [page, ds] = rootConfig(this.s);
    return this.notion.connector([
      { tenantId: TENANT, connectorInstance: "a", apiToken: TOKEN, containers: [page!] },
      { tenantId: TENANT, connectorInstance: "b", apiToken: TOKEN, containers: [ds!] },
    ]);
  }

  override runs() {
    return 100;
  }

  actions() {
    return [
      ...worldActions(this.s),
      action("run", { key: Gen.choice(["page", "ds"]) }, async ({ key }) => { await fullRun(this.connector, key, 10); }),
      action("concurrentRuns", {}, async () => { await Promise.all([fullRun(this.connector, "page", 5), fullRun(this.connector, "ds", 5), fullRun(this.connector, "page", 100)]); }),
      action("faultyRun", { type: Gen.choice<FaultType>(["429", "500", "timeout"]), at: Gen.int(0, 20) }, async ({ type, at }) => {
        this.notion.fault = { at, type };
        await fullRun(this.connector, "page", 10);
        this.notion.fault = null;
      }),
      action("advance", { ms: Gen.choice([100, 30_000, 120_000]) }, ({ ms }) => { this.notion.clock.t += ms; }),
    ];
  }

  check(c: C) {
    const requests = this.notion.requests;
    const writes = requests.filter((r) => !(r.method === "GET" || (r.method === "POST" && /^\/v1\/data_sources\/[^/]+\/query$/.test(r.path))));
    c.verify(writes.length === 0, `not read-only: ${writes.map((r) => `${r.method} ${r.path}`)}`);
    c.verify(requests.every((r) => r.version === requests[0]?.version && /^\d{4}-\d{2}-\d{2}$/.test(r.version)), "Notion-Version not pinned");
    const times = requests.map((r) => r.at).sort((a, b) => a - b);
    const over = times.findIndex((t, i) => i >= 180 && t - times[i - 180]! < 60_000);
    c.verify(over === -1, `181 requests within ${over === -1 ? 0 : times[over]! - times[over - 180]!} ms`);
  }
}

lawTest(() => new NotionReadOnlyAndPoliteLaw());

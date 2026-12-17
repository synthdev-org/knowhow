// N2: no emitted page lies outside its root. Links of every kind (page links, mentions, database links, linked
// views, literal tags) never pull a page in, also when the run is paged.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { fullRun, Notion, rootConfig, rootOf, seed, TENANT, TOKEN, worldActions } from "./support/notion-world.ts";

class NotionContainmentLaw extends Law {
  s = seed();
  notion = new Notion(new Map([[TOKEN, this.s.world]]));
  violations: string[] = [];

  given() {
    this.s = seed();
    this.notion = new Notion(new Map([[TOKEN, this.s.world]]));
    this.violations = [];
  }

  actions() {
    return [
      ...worldActions(this.s),
      action("run", { key: Gen.choice(["page", "ds"]), limit: Gen.choice([1, 3, 100]) }, async ({ key, limit }) => {
        const connector = this.notion.connector([{ tenantId: TENANT, connectorInstance: "i", apiToken: TOKEN, containers: rootConfig(this.s) }]);
        const run = await fullRun(connector, key, limit);
        const live = new Set(this.s.world.live(rootOf(this.s, key)));
        for (const doc of run.docs) if (!live.has(doc.sourceId)) this.violations.push(`${key} emitted outside page "${doc.title}"`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

lawTest(() => new NotionContainmentLaw());

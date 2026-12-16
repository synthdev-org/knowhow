// N1 (spec-notion-connector.md "Laws"): a successful full run emits each live, shared page under the root exactly
// once, with all of its content. A run may only fail where a query window cannot be advanced.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { fullRun, Notion, rootConfig, rootOf, seed, sorted, TENANT, TOKEN, worldActions } from "./support/notion-world.ts";

class NotionCompletenessLaw extends Law {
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
        const w = this.s.world;
        if (run.error) {
          if (!w.uncompletable()) this.violations.push(`${key} run failed: ${String(run.error)}`);
          return;
        }
        const live = w.live(rootOf(this.s, key));
        const got = run.docs.map((d) => d.sourceId);
        if (sorted(got) !== sorted(live)) {
          const missing = live.filter((id) => !got.includes(id)).map((id) => w.get(id)!.title);
          const extra = got.filter((id, i) => !live.includes(id) || got.indexOf(id) !== i);
          this.violations.push(`${key}: missing [${missing}] extra or repeated [${extra}]`);
        }
        for (const doc of run.docs) {
          for (const token of w.tokens(w.get(doc.sourceId)!)) {
            if (!doc.content.includes(token)) this.violations.push(`${w.get(doc.sourceId)!.title} lost ${token}`);
          }
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

lawTest(() => new NotionCompletenessLaw());

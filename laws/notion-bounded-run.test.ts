// N5: the cursor survives a JSON round-trip; the same cursor gives the same response; cycles terminate; every
// non-terminal response holds exactly `limit` documents.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { fullRun, Notion, pick, rootConfig, rootOf, seed, TENANT, TOKEN, worldActions } from "./support/notion-world.ts";

class NotionBoundedRunLaw extends Law {
  s = seed();
  notion = new Notion(new Map([[TOKEN, this.s.world]]));
  violations: string[] = [];

  given() {
    this.s = seed();
    this.notion = new Notion(new Map([[TOKEN, this.s.world]]));
    this.violations = [];
  }

  private connector() {
    return this.notion.connector([{ tenantId: TENANT, connectorInstance: "i", apiToken: TOKEN, containers: rootConfig(this.s) }]);
  }

  actions() {
    const w = () => this.s.world;
    return [
      ...worldActions(this.s),
      // a real parent cycle through the root: the root becomes a child of its own descendant
      action("cycle", { n: Gen.int(0, 999) }, ({ n }) => {
        const under = w().live(this.s.pageRoot.id).filter((id) => id !== this.s.pageRoot.id);
        const id = pick(under, n);
        if (id) w().move(this.s.pageRoot, id);
      }),
      action("run", { key: Gen.choice(["page", "ds"]), limit: Gen.int(1, 4) }, async ({ key, limit }) => {
        const run = await fullRun(this.connector(), key, limit);
        if (run.error) {
          // after a cycle the root has ancestors, and unsharing one unshares the root: a rightful 404
          const rootGone = w().unreachable(w().get(rootOf(this.s, key))!);
          if (!w().uncompletable() && !rootGone) this.violations.push(`run failed: ${String(run.error)}`);
          return;
        }
        const sizes = run.responses;
        if (sizes.slice(0, -1).some((s) => s !== limit) || sizes.at(-1)! > limit) this.violations.push(`limit ${limit}, response sizes ${sizes}`);
        if (new Set(run.docs.map((d) => d.sourceId)).size !== run.docs.length) this.violations.push("a page emitted twice in one run");
        // replay every cursor on a fresh connector, twice
        const fresh = this.connector();
        for (const cursor of run.cursors) {
          const request = { tenantId: TENANT, containerKey: key, cursor, limit };
          const first = JSON.stringify(await fresh.fetchAll(request));
          const second = JSON.stringify(await fresh.fetchAll(request));
          if (first !== second) this.violations.push(`cursor ${cursor} gave two different responses`);
        }
      }),
    ];
  }

  override runs() {
    return 200;
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

lawTest(() => new NotionBoundedRunLaw());

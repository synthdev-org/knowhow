// N6: `sourceId` is stable across rename and move; `assertedAt` is `last_edited_time`; title and url come from the
// page object; every non-empty row property appears in `content`, one `Name: value` line each, before the markdown.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { fullRun, Notion, rootConfig, seed, TENANT, TOKEN, worldActions, type Node } from "./support/notion-world.ts";

class NotionDocumentFidelityLaw extends Law {
  s = seed();
  notion = new Notion(new Map([[TOKEN, this.s.world]]));
  violations: string[] = [];

  given() {
    this.s = seed();
    this.notion = new Notion(new Map([[TOKEN, this.s.world]]));
    this.violations = [];
  }

  private rowLines(row: Node): [string, string[]][] {
    const v = row.rev;
    const lines: [string, string[]][] = [
      ["Name", [row.title]],
      ["Notes", [`note ${v}`, `second line ${v}`]],
      ["Score", [String(v % 2 === 0 ? 0 : v)]],
      ["Done", []],
      ["Kind", [`kind-${v}`]],
      ["Tags", [`tag-a${v}`, `tag-b${v}`]],
      ["When", ["2026-03-04"]],
      ["Site", [`https://example.com/${v}`]],
      ["State", [`state-${v}`]],
    ];
    const relations = this.s.world.relationIds(row);
    if (relations.length > 0) lines.push(["Links", relations]);
    return lines;
  }

  actions() {
    return [
      ...worldActions(this.s),
      action("run", { key: Gen.choice(["page", "ds"]) }, async ({ key }) => {
        const connector = this.notion.connector([{ tenantId: TENANT, connectorInstance: "i", apiToken: TOKEN, containers: rootConfig(this.s) }]);
        const run = await fullRun(connector, key);
        const w = this.s.world;
        for (const doc of run.docs) {
          const node = w.get(doc.sourceId);
          // the id is Notion's page id, whatever the page is now called or wherever it now sits
          if (node?.kind !== "page" || doc.sourceId !== node.id) { this.violations.push(`sourceId ${doc.sourceId} is not a page id`); continue; }
          const bad = (what: string) => this.violations.push(`${node.title}: ${what}`);
          if (doc.format !== "markdown") bad(`format ${doc.format}`);
          if (doc.title !== node.title) bad(`title ${doc.title}`);
          if (doc.sourceUrl !== `https://www.notion.so/T-${node.id.replaceAll("-", "")}`) bad(`url ${doc.sourceUrl}`);
          if (doc.assertedAt !== node.editedAt) bad(`assertedAt ${doc.assertedAt}, last_edited_time ${node.editedAt}`);
          const lines = doc.content.split("\n");
          if (w.get(node.parent ?? "")?.kind !== "ds") continue;
          const expected = this.rowLines(node);
          const head = lines.slice(0, expected.length);
          for (const [name, values] of expected) {
            const line = head.find((l) => l.startsWith(`${name}: `));
            if (!line || line.length <= name.length + 2) bad(`no leading line for property ${name}: ${head.join(" | ")}`);
            else for (const value of values) if (!line.includes(value)) bad(`${name} lacks ${value}`);
          }
          if (lines.some((l) => l.startsWith("Empty: ") || l.startsWith("Nothing: "))) bad("a line for an empty property");
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }
}

lawTest(() => new NotionDocumentFidelityLaw());

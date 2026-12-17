// N3: under any fault, a run throws the kind in the error table or is still complete. Only a child 404 omits a
// page. The token never appears in an error or log line.
import { inspect } from "node:util";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { fullRun, Notion, rootConfig, rootOf, seed, sorted, TENANT, TOKEN, worldActions, type FaultType } from "./support/notion-world.ts";

const FAULTS: FaultType[] = ["429", "500", "503", "401", "403", "404", "timeout", "network", "body-timeout", "truncated"];
const KIND: Record<string, string> = { "429": "rate_limited", "500": "transient", "503": "transient", "401": "auth", "403": "auth", "404": "permanent", timeout: "transient", network: "transient", "body-timeout": "transient", truncated: "permanent" };

class NotionNoShortSuccessLaw extends Law {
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
      action("faultyRun", { key: Gen.choice(["page", "ds"]), type: Gen.choice(FAULTS), at: Gen.int(0, 40), limit: Gen.choice([2, 100]) }, async ({ key, type, at, limit }) => {
        const connector = this.notion.connector([{ tenantId: TENANT, connectorInstance: "i", apiToken: TOKEN, containers: rootConfig(this.s) }]);
        this.notion.fault = { at, type };
        this.notion.fired = null;
        const lines: string[] = [];
        const methods = ["log", "info", "warn", "error", "debug"] as const;
        const original = methods.map((m) => console[m]);
        for (const m of methods) console[m] = (...args: unknown[]) => { lines.push(inspect(args, { depth: 10 })); };
        let run;
        try {
          run = await fullRun(connector, key, limit);
        } finally {
          methods.forEach((m, i) => { console[m] = original[i]!; });
          this.notion.fault = null;
        }
        if (lines.some((l) => l.includes(TOKEN))) this.violations.push("token in a log line");

        const w = this.s.world;
        const fired = this.notion.fired as { type: FaultType; path: string } | null;
        const rootId = rootOf(this.s, key).replaceAll("-", "");
        const target = fired?.path.split("/")[3]?.replaceAll("-", "") ?? "";
        const rootFailure = fired?.type === "404" && target === rootId;

        if (run.error) {
          const error = run.error as { kind?: string; retryAfterSeconds?: number; message: string };
          const text = `${inspect(error, { depth: 10, showHidden: true })} ${error.message} ${JSON.stringify(error)}`;
          if (text.includes(TOKEN)) this.violations.push(`token in the error: ${error.message}`);
          if (!fired) {
            if (!w.uncompletable()) this.violations.push(`failed without a fault: ${error.message}`);
          } else if (error.kind !== KIND[fired.type] && !(w.uncompletable() && error.kind === "permanent")) {
            this.violations.push(`${fired.type} on ${fired.path} gave ${error.kind}: ${error.message}`);
          } else if (fired.type === "429" && error.retryAfterSeconds !== 7) {
            this.violations.push(`429 lost Retry-After: ${error.retryAfterSeconds}`);
          } else if (fired.type === "404" && !rootFailure) {
            this.violations.push(`a child 404 on ${fired.path} failed the run`);
          }
          return;
        }
        if (rootFailure && !fired!.path.startsWith("/v1/blocks/")) this.violations.push(`root 404 on ${fired!.path} succeeded`);
        const root = rootOf(this.s, key);
        const all = w.live(root);
        const required = fired?.type === "404" ? w.live(root, new Set([target])) : all;
        const got = run.docs.map((d) => d.sourceId);
        const missing = required.filter((id) => !got.includes(id));
        if (missing.length > 0) this.violations.push(`short success after ${fired?.type ?? "no fault"} on ${fired?.path}: missing ${missing.map((id) => w.get(id)!.title)}`);
        if (got.some((id) => !all.includes(id)) || new Set(got).size !== got.length) this.violations.push(`bad success: ${sorted(got)}`);
        for (const doc of run.docs) {
          // a 404 on a block of this page may drop that block's text
          if (fired?.type === "404") break;
          for (const token of w.tokens(w.get(doc.sourceId)!)) if (!doc.content.includes(token)) this.violations.push(`short content after ${fired?.type}: ${doc.title}`);
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

lawTest(() => new NotionNoShortSuccessLaw());

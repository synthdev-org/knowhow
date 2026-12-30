// lexlegis law (structural) (plan-memory-groups.md G3, G2-review finding c): the viewer's group set reaches SQL ONLY through `viewerGroupsParam`,
// which returns [] for a missing viewer and drops malformed ids. A read adapter that bound the raw `viewerGroups` (or any other array) as the
// `$n::uuid[]` would bypass both guards; this scan fails if any non-test source under the indexing Postgres adapters mentions `viewerGroups`
// anywhere except (1) as an argument of `viewerGroupsParam(`, or (2) a declaration (`viewerGroups: readonly string[]`, a parameter or type member).
// Same scan on mcp-server: `viewerGroups` in a QueryContext is built ONLY in query-context.ts from the resolved principal's `groupIds`, and only
// when a member id exists (finding f, static half). Negative control and liveness keep the regex honest.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { action, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

const ROOT = join(import.meta.dirname, "..");
const PG = join(ROOT, "packages/indexing/src/adapters/postgres");
const MCP = join(ROOT, "packages/mcp-server/src");

const nonTest = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.ts$/.test(f) && !/\.(test|spec)\.ts$|\.d\.ts$|integration/.test(f)).map((f) => join(dir, f));

/** Mentions of `viewerGroups` that are neither a `viewerGroupsParam(...)` argument nor a declaration. */
export function bypasses(src: string): string[] {
  const withoutGuarded = src.replace(/viewerGroupsParam\([^()]*\)/g, "GUARDED");
  return [...withoutGuarded.matchAll(/[^\n]*\bviewerGroups\b[^\n]*/g)]
    .map((m) => m[0].trim())
    .filter((line) => !/\bviewerGroups\??:\s*readonly string\[\]/.test(line) && !/^(\/\/|\*|\/\*)/.test(line) && !/^import /.test(line));
}

class ViewerGroupsParamScanLaw extends Law {
  given() {}
  override runs() {
    return 1;
  }
  actions() {
    return [action("scan", {}, async () => {})];
  }
  check(c: C) {
    // Negative controls: the raw set bound as a parameter, and a raw spread, are flagged; the guarded call and a declaration are not.
    c.verify(bypasses("client.query(SQL, [a, req.viewer, req.viewerGroups]);").length === 1, "negative control: a raw viewerGroups parameter was not flagged");
    c.verify(bypasses("const g = [...ctx.viewerGroups];").length === 1, "negative control: a raw viewerGroups spread was not flagged");
    c.verify(bypasses("client.query(SQL, [a, viewerGroupsParam(req.viewer, req.viewerGroups)]);").length === 0, "the guarded call was flagged");
    c.verify(bypasses("  viewerGroups: readonly string[];").length === 0 && bypasses("async find(a, viewerGroups: readonly string[])").length === 0, "a declaration was flagged");

    const files = nonTest(PG);
    c.verify(files.length > 5, "liveness: the scan found no postgres adapter files");
    let guarded = 0;
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      guarded += (src.match(/viewerGroupsParam\(/g) ?? []).length;
      for (const line of bypasses(src)) c.verify(false, `${f.slice(ROOT.length + 1)}: viewerGroups used outside viewerGroupsParam: ${line.slice(0, 140)}`);
    }
    c.verify(guarded >= 12, `liveness: expected at least 12 guarded call sites in the postgres adapters, saw ${guarded}`);

    // Every SQL statement that composes the viewer predicate is executed with a viewerGroupsParam in the SAME query call (statement-level, not file-level).
    for (const f of files.filter((x) => /pg-(index-query|document-catalog|hit-source-lookup)\.ts$/.test(x))) {
      const src = readFileSync(f, "utf8");
      const calls = [...src.matchAll(/\.query(?:<[^>]*>)?\(\s*([A-Z_]+)\s*,\s*\[([^\]]*)\]/g)];
      for (const [, name, args] of calls) {
        const body = new RegExp(`const ${name}\\b[^=]*=([\\s\\S]*?)\\n(?:export )?const |export const ${name}\\b[^=]*=([\\s\\S]*?)\\n(?:export )?const `).exec(src)?.[0] ?? "";
        // The lexical arm reuses the dense arm's `params` (slice(1)); accepted only when that shared array is itself built with viewerGroupsParam.
        const sharedParams = /\bparams\b/.test(args!) && /const params\b[^=]*=\s*(?:\[[\s\S]*?viewerGroupsParam\(|searchCandidateParams\()/.test(src);
        if (/viewerFilterSql|VIEWER_FILTER_SQL/.test(body) && !/viewerGroupsParam\(/.test(args!) && !sharedParams) c.verify(false, `${f.slice(ROOT.length + 1)}: ${name} composes the viewer filter but its parameters carry no viewerGroupsParam`);
      }
    }

    // mcp-server: the only place a QueryContext gets viewerGroups is query-context.ts, from the principal, gated on a member id.
    const sites = nonTest(MCP).flatMap((f) => [...readFileSync(f, "utf8").matchAll(/[^\n]*\bviewerGroups\s*:[^\n]*/g)].map((m) => ({ f: f.slice(ROOT.length + 1), line: m[0].trim() })));
    for (const s of sites.filter((x) => !/^(\/\/|\*)/.test(x.line))) c.verify(s.f.endsWith("domain/query-context.ts"), `${s.f}: builds viewerGroups outside query-context.ts: ${s.line}`);
    c.verify(sites.some((s) => /identity\.memberId !== undefined \? \[\.\.\.\(identity\.groupIds \?\? \[\]\)\] : \[\]|viewerGroups: \[\.\.\.\(identity\.groupIds \?\? \[\]\)\] \}/.test(s.line)), "liveness: query-context.ts no longer derives viewerGroups from identity.groupIds gated on memberId");
  }
}

lawTest(() => new ViewerGroupsParamScanLaw());

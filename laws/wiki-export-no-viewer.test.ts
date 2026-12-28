// lexlegis law (structural) (spec-shared-memory.md findings 5 and 10): wiki ingress, the Confluence export, structure observation and
// the admin tooling are no-viewer callers. Every QueryContext they build must leave `viewer` unset, so the read path
// narrows to org-visible rows and a private note can never reach a wiki page or an export.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { action, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

const ROOT = join(import.meta.dirname, "..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "node_modules" || name === "dist" ? [] : walk(p);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [p] : [];
  });
}

const files = [...walk(join(ROOT, "packages/wiki/src")), ...walk(join(ROOT, "apps/server/src/tooling"))];

// A QueryContext literal is the object that sets `includeSuperseded:`; take its enclosing braces.
function contextLiterals(src: string): string[] {
  const out: string[] = [];
  for (let at = src.indexOf("includeSuperseded:"); at !== -1; at = src.indexOf("includeSuperseded:", at + 1)) {
    let start = at;
    for (let depth = 0; start > 0; start--) {
      if (src[start] === "}") depth++;
      if (src[start] === "{" && depth-- === 0) break;
    }
    let end = at;
    for (let depth = 0; end < src.length; end++) {
      if (src[end] === "{") depth++;
      if (src[end] === "}" && depth-- === 0) break;
    }
    out.push(src.slice(start, end + 1));
  }
  return out;
}

const sites = files.flatMap((f) => contextLiterals(readFileSync(f, "utf8")).map((lit) => ({ f, lit })));

class WikiExportNoViewerLaw extends Law {
  given() {}

  actions() {
    return [action("scan", {}, async () => {})];
  }

  check(c: C) {
    // Liveness guard: a drop means the scan went blind, not that the code is safe.
    for (const name of ["edge.ts", "run-confluence-export.ts", "observe-structure.ts"]) {
      c.verify(sites.some((s) => s.f.endsWith(name)), `no QueryContext site found in ${name}`);
    }
    for (const { f, lit } of sites) {
      c.verify(!/\bviewer\b\s*[:,}]|\.\.\./.test(lit), `${f} sets a viewer (or spreads) in a QueryContext literal`);
    }
  }
}

lawTest(() => new WikiExportNoViewerLaw());

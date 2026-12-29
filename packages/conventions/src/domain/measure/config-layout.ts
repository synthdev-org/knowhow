// Entry 17 (plan-conventions-pattern-catalog.md): where environment reads live. Two items, both over LITERAL reads (a read whose
// variable name is not a literal is already reported by `env:unresolved-dynamic-reads` and is not counted here):
//   env:reads-in-config-files          N of M literal env reads in non-test source that sit in a config location
//   config:packages-with-config-file   M packages with >= 1 literal env read; N of them have a config file or directory (depth <= 3)
// A config location is a file whose stem EQUALS config/configuration/settings/env (so `vitest.config.ts`, whose stem is `vitest.config`,
// is a tool config and does not match), or a file inside a directory named `config`. Reads in `main.ts` are not config sites and are
// listed as the exceptions. Decisions (agent-assessed 2026-12-19; owner may overrule): the read count is per read, not per line (the
// shared scanner yields one site per read, so a line with two reads counts twice); text scan only, so a file that failed to parse
// still counts (nothing here depends on the parse).
import type { MeasureContext, MeasureModule } from "./module.js";
import { byString, envReadSites, item, stem } from "./shared.js";

const CONFIG_STEMS: ReadonlySet<string> = new Set(["config", "configuration", "settings", "env"]);
const MAX_CONFIG_DEPTH = 3;

/** True when `path` is a config file by stem, or lies in a `config` directory. */
const isConfigPath = (path: string): boolean => CONFIG_STEMS.has(stem(path)) || path.split("/").slice(0, -1).includes("config");

/** Config file/dir within MAX_CONFIG_DEPTH path segments below the package root (a file `src/config.ts` is depth 2, a dir `src/config` is depth 2). */
function hasShallowConfig(path: string, pkg: string): boolean {
  const rel = (pkg === "." ? path : path.slice(pkg.length + 1)).split("/");
  const dirs = rel.slice(0, -1);
  const dirIdx = dirs.indexOf("config");
  return (dirIdx >= 0 && dirIdx + 1 <= MAX_CONFIG_DEPTH) || (CONFIG_STEMS.has(stem(path)) && rel.length <= MAX_CONFIG_DEPTH);
}

function measure(ctx: MeasureContext) {
  const sites = [...envReadSites(ctx.view.sources, ctx.units)].filter((s) => s.name !== null);
  if (sites.length === 0) return [];
  const inConfig = sites.filter((s) => isConfigPath(s.path));
  const readers = new Set(sites.map((s) => s.pkg));
  const withConfig = new Set<string>();
  for (const f of ctx.view.sources) {
    const unit = ctx.view.unitOf(f.path);
    if (unit !== null && hasShallowConfig(f.path, unit)) withConfig.add(unit);
  }
  const without = [...readers].filter((p) => !withConfig.has(p)).sort(byString);
  return [
    item("env:reads-in-config-files", "literal environment-variable reads in non-test source located in a config, settings or env file", inConfig.length, sites.length, sites.filter((s) => !isConfigPath(s.path)).map((s) => s.path)),
    item("config:packages-with-config-file", "packages that read environment variables and have a config or settings file or directory", readers.size - without.length, readers.size, without),
  ];
}

export const configLayoutModule: MeasureModule = {
  id: "config-layout",
  family: "config",
  languages: ["typescript", "javascript", "go", "python", "java", "kotlin", "php"],
  status: "experimental",
  maxItems: 2,
  measure,
  templates: [
    {
      match: "env:reads-in-config-files",
      kind: "env-reads-in-config",
      title: "Where environment variables are read",
      subject: "literal environment-variable reads in non-test source",
      rest: "are located in a config, settings or env file",
      exampleKind: "exceptions",
      nonDiscoverable: true,
    },
    {
      match: "config:packages-with-config-file",
      kind: "config-file-per-package",
      title: "Per-package configuration",
      subject: "packages that read environment variables",
      rest: "have a config or settings file or directory",
      exampleKind: "exceptions",
      nonDiscoverable: false, // the numerator is a path fact (a config file or directory exists); only the denominator reads content (FLAG-7)
      packageScoped: true,
    },
  ],
};

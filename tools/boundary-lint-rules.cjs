"use strict";

/**
 * Shared dependency-cruiser rule-building logic.
 *
 * Both the real boundary-lint config (`.dependency-cruiser.cjs` at the repo
 * root) and the tripwire fixture's config
 * (`tools/boundary-lint-fixture/dependency-cruiser.fixture.cjs`) import this
 * module, so the rule-generation logic exists exactly once and cannot drift
 * between "the linter that guards real code" and "the linter the meta-test
 * proves actually works".
 *
 * The dependency *graph* itself (module name -> allowed-dependency names) is
 * a separate, even more single-source-of-truth artifact: `module-graph.json`
 * for the real repo, `boundary-lint-fixture/fixture-module-graph.json` for
 * the fixture. This file only turns a graph object into dependency-cruiser
 * `forbidden` rules — it owns no graph data of its own.
 */

/**
 * Escape a string for safe embedding inside a regular expression.
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Map a short module name (as used in module-graph.json) to the repo-relative
 * directory it lives under. "connectors-x" -> "<packagesRoot>/connectors/x";
 * every other name -> "<packagesRoot>/<name>".
 *
 * @param {string} shortName
 * @param {string} packagesRoot
 * @returns {string}
 */
function dirForModule(shortName, packagesRoot) {
  const CONNECTOR_PREFIX = "connectors-";
  if (shortName.startsWith(CONNECTOR_PREFIX)) {
    return `${packagesRoot}/connectors/${shortName.slice(CONNECTOR_PREFIX.length)}`;
  }
  return `${packagesRoot}/${shortName}`;
}

/**
 * Build a dependency-cruiser `forbidden` rule array from a module dependency
 * graph.
 *
 * Encodes two families of rule:
 *
 * 1. **Allowed-edge rules** — one per module in `graph`, forbidding any
 *    dependency on another graph module's directory except the ones listed
 *    as that module's allowed edges (a module may always depend on its own
 *    files; that is not a "cross-module" edge at all).
 * 2. **No-deep-import rules** (architecture rule 14) — one per source root
 *    (every graph module, plus any extra `appDirs`), forbidding an import
 *    that reaches past another package's barrel into that package's
 *    `src/domain|app|adapters` directories directly. A module may still
 *    freely import its *own* domain/app/adapters internals — only *cross*
 *    package deep imports are forbidden.
 *
 * @param {Record<string, string[]>} graph - moduleName -> allowed dependency module names
 * @param {object} [opts]
 * @param {string} [opts.packagesRoot] - repo-relative root packages live under (default "packages")
 * @param {string[]} [opts.appDirs] - extra repo-relative source roots (e.g. ["apps/server"]) that
 *   are exempt from the allowed-edge rules (composition roots may depend on any module) but are
 *   still subject to the no-deep-import rule.
 * @returns {object[]} dependency-cruiser `forbidden` rule objects
 */
function buildForbiddenRules(graph, opts = {}) {
  const packagesRoot = opts.packagesRoot || "packages";
  const appDirs = opts.appDirs || [];

  const moduleNames = Object.keys(graph);
  const moduleDirs = moduleNames.map((name) => dirForModule(name, packagesRoot));

  const rules = [];

  // 1. Allowed-edge rules.
  moduleNames.forEach((name) => {
    const ownDir = dirForModule(name, packagesRoot);
    const allowedDirs = new Set(
      (graph[name] || []).map((allowedName) => dirForModule(allowedName, packagesRoot)),
    );
    const forbiddenDirs = moduleDirs.filter(
      (dir) => dir !== ownDir && !allowedDirs.has(dir),
    );

    if (forbiddenDirs.length > 0) {
      rules.push({
        name: `no-illegal-edge-${name}`,
        severity: "error",
        comment:
          `"${name}" may only depend on ${JSON.stringify(graph[name] || [])} ` +
          "per tools/module-graph.json (docs/specs/spec-modules.md's dependency graph).",
        from: { path: `^${escapeRegExp(ownDir)}/src` },
        to: {
          path: forbiddenDirs.map((dir) => `^${escapeRegExp(dir)}/`),
        },
      });
    }
  });

  // 2. No-deep-import rules (architecture rule 14).
  const allSourceDirs = [...moduleDirs, ...appDirs];
  allSourceDirs.forEach((ownDir) => {
    rules.push({
      name: `no-deep-import-${ownDir.replaceAll("/", "-")}`,
      severity: "error",
      comment:
        "Cross-package imports must resolve to another package's barrel (src/index.ts) only " +
        "— never reach past it into that package's src/domain|app|adapters directly " +
        "(architecture rule 14). A package may still import its own domain/app/adapters freely.",
      from: { path: `^${escapeRegExp(ownDir)}/src` },
      to: {
        path: `^${escapeRegExp(packagesRoot)}/(?:connectors/)?[^/]+/src/(domain|app|adapters)/`,
        pathNot: `^${escapeRegExp(ownDir)}/src/(domain|app|adapters)/`,
      },
    });
  });

  return rules;
}

module.exports = { buildForbiddenRules, dirForModule, escapeRegExp };

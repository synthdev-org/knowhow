"use strict";

// Boundary lint (Phase 0 D6): encodes spec-modules.md's dependency graph +
// architecture rule 14 (no deep imports) as an enforced, CI-checked ruleset.
//
// The graph itself lives in exactly one place — tools/module-graph.json —
// and is required (not hand-copied) here, so this config and the future
// migration-order derivation (Phase 0 D5) can never drift against each
// other or against spec-modules.md. The rule-*building* logic is shared with
// the tripwire fixture's config via tools/boundary-lint-rules.cjs, so the
// enforcement mechanism the meta-test proves is the exact same code path
// that runs against real source.
const moduleGraph = require("./tools/module-graph.json");
const { buildForbiddenRules } = require("./tools/boundary-lint-rules.cjs");

module.exports = {
  forbidden: buildForbiddenRules(moduleGraph, {
    packagesRoot: "packages",
    // apps/server is the composition root (architecture rule 5): it may
    // depend on any module package, so it is deliberately excluded from the
    // allowed-edge rules. It is still bound by the no-deep-import rule below
    // — even the composition root may only reach another package's barrel.
    appDirs: ["apps/server"],
  }),
  options: {
    doNotFollow: {
      path: "node_modules",
    },
    exclude: {
      // packages/ui and packages/admin are deliberately
      // excluded: all three are non-domain-module packages (pure
      // presentation — no domain/app/adapters shape, see
      // docs/adr/0003-ui-component-library-package.md,
      // docs/adr/0002-marketing-site-separate-from-wiki.md, and
      // docs/adr/0005-admin-webapp-package.md), compile under their own
      // JSX/DOM tsconfigs rather than the NodeNext tsconfig.base.json every
      // graph module (and this scan) resolves against, and aren't part of
      // module-graph.json. Backend isolation from them is enforced instead
      // by pnpm's workspace dependency resolution: no backend package.json
      // declares "@knowhow/ui" or "@knowhow/admin",
      // so none can be imported at all — see the ADRs for the full
      // rationale (ADR 0005 D10: "no new CI lint rule for packages/admin").
      // client-py is Python (no package.json); its one .mts test helper imports mcp-server.
      path: "(^|/)(dist|node_modules)(/|$)|^packages/(ui|admin|client-py)/",
    },
    // The shared compiler-options base every package's tsconfig.json
    // extends — gives dependency-cruiser the same module resolution rules
    // (NodeNext) every package is actually compiled with.
    tsConfig: {
      fileName: "tsconfig.base.json",
    },
    tsPreCompilationDeps: true,
  },
};

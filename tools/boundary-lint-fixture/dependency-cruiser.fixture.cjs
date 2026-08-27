"use strict";

// dependency-cruiser config for the boundary-lint tripwire fixture
// (tools/boundary-lint-fixture/). This fixture lives outside the real
// `packages`/`apps` globs on purpose (see check-tripwire.ts) so it never
// shows up in a real `pnpm run lint:boundary` report — its only job is to
// prove, in CI, that the rule-generation mechanism in
// tools/boundary-lint-rules.cjs actually catches what it claims to catch.
//
// It reuses the exact same rule-building helper the real
// .dependency-cruiser.cjs uses, applied to a tiny fake graph
// (fixture-module-graph.json) instead of the real module-graph.json — so
// there is one rule-generation code path, not a second hand-copied one that
// could silently diverge from what actually guards real source.
const path = require("node:path");
const fixtureGraph = require("./fixture-module-graph.json");
const { buildForbiddenRules } = require("../boundary-lint-rules.cjs");

const packagesRoot = path
  .relative(path.join(__dirname, "..", ".."), path.join(__dirname, "fake-packages"))
  .split(path.sep)
  .join("/");

module.exports = {
  forbidden: buildForbiddenRules(fixtureGraph, { packagesRoot }),
  options: {
    doNotFollow: {
      path: "node_modules",
    },
  },
};

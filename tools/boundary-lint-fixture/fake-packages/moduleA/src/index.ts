// Fixture violation #1 — illegal edge: fixture-module-graph.json does not
// list moduleB as an allowed dependency of moduleA, so this import must be
// caught by the generated `no-illegal-edge-moduleA` rule.
export { moduleBMarker } from "../../moduleB/src/index";

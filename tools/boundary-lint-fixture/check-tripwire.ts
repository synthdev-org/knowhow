// Phase 0 D6's tripwire meta-test.
//
// This is the one genuinely load-bearing test Phase 0 ships (see
// docs/plans/plan-phase-0.md's "Testing requirements"): it does not test the
// fixture, it tests that the boundary-lint *enforcement mechanism* itself
// actually catches what it claims to catch. CI calls this script (via
// `pnpm run lint:boundary:tripwire`); it must:
//
//   - EXIT NON-ZERO if the linter fails to catch either deliberate violation
//     planted in ./fake-packages/ (an illegal edge, and a deep import past a
//     barrel).
//   - EXIT ZERO if the linter correctly reports both.
//
// It uses dependency-cruiser's programmatic API against
// ./dependency-cruiser.fixture.cjs, which builds its ruleset from the same
// tools/boundary-lint-rules.cjs helper the real .dependency-cruiser.cjs
// uses (applied to a tiny fake graph, fixture-module-graph.json) — so this
// proves the actual rule-generation code path, not a reimplementation of it.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { cruise } from "dependency-cruiser";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface ExpectedViolation {
  label: string;
  ruleName: string;
  from: string;
  to: string;
}

interface FixtureConfig {
  forbidden: unknown[];
  options?: Record<string, unknown>;
}

interface Violation {
  from: string;
  to: string;
  rule?: { name?: string };
}

async function main(): Promise<void> {
  const fixtureConfig = require("./dependency-cruiser.fixture.cjs") as FixtureConfig;
  const fixtureDir = path.join(__dirname, "fake-packages");

  const result = await cruise([fixtureDir], {
    validate: true,
    ruleSet: { forbidden: fixtureConfig.forbidden as never },
    ...(fixtureConfig.options ?? {}),
  });

  const output = result.output;
  if (typeof output === "string") {
    throw new Error(
      "Expected dependency-cruiser to return a structured result object, got a string — " +
        "did an outputType option leak into dependency-cruiser.fixture.cjs's options?",
    );
  }

  const violations = (output as { summary: { violations: Violation[] } }).summary
    .violations;

  const expected: ExpectedViolation[] = [
    {
      label: "illegal edge — moduleA imports moduleB, which is not in its allowed-edge list",
      ruleName: "no-illegal-edge-moduleA",
      from: "tools/boundary-lint-fixture/fake-packages/moduleA/src/index.ts",
      to: "tools/boundary-lint-fixture/fake-packages/moduleB/src/index.ts",
    },
    {
      label:
        "deep import — moduleC reaches past moduleD's barrel straight into its src/domain/",
      ruleName: "no-deep-import-tools-boundary-lint-fixture-fake-packages-moduleC",
      from: "tools/boundary-lint-fixture/fake-packages/moduleC/src/index.ts",
      to: "tools/boundary-lint-fixture/fake-packages/moduleD/src/domain/thing.ts",
    },
  ];

  const missing = expected.filter(
    (exp) =>
      !violations.some(
        (v) => v.rule?.name === exp.ruleName && v.from === exp.from && v.to === exp.to,
      ),
  );

  // Also guard against the fixture (or the rule generator) drifting into
  // reporting extra, unaccounted-for violations — this check's job is to
  // assert exactly the two deliberate violations, not "at least" them.
  const unexpected = violations.filter(
    (v) => !expected.some((exp) => exp.ruleName === v.rule?.name),
  );

  if (missing.length > 0) {
    console.error("Boundary-lint tripwire FAILED — the linter did not catch:");
    missing.forEach((exp) => console.error(`  - ${exp.label}`));
    console.error(`\nViolations actually reported (${violations.length}):`);
    console.error(JSON.stringify(violations, null, 2));
    process.exit(1);
  }

  if (unexpected.length > 0) {
    console.error(
      "Boundary-lint tripwire FAILED — unexpected violation(s) reported; the fixture or " +
        "rule generator has drifted from what this check asserts:",
    );
    console.error(JSON.stringify(unexpected, null, 2));
    process.exit(1);
  }

  console.log("Boundary-lint tripwire OK — the linter correctly caught both violations:");
  expected.forEach((exp) => console.log(`  - ${exp.label}`));
  process.exit(0);
}

try {
  await main();
} catch (error: unknown) {
  console.error("Boundary-lint tripwire check crashed:", error);
  process.exit(1);
}

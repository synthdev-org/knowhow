// Fixed vocabulary for the `test-layout` module: test frameworks recognised by the module specifier a test file imports.
// Data only (agent-assessed 2026-12-19; owner may overrule). `family` limits a framework to the files of one language family so
// a Go `testing` import is never read from a JS file. A framework outside this list is simply not reported.
export type TestFamily = "js" | "go" | "py" | "php" | "jvm";

export interface TestFramework {
  /** The name shown in the sentence (catalogue text, never repo text). */
  readonly name: string;
  readonly family: TestFamily;
  readonly exact: readonly string[];
  readonly prefixes: readonly string[];
}

export const TEST_FRAMEWORKS: readonly TestFramework[] = [
  { name: "vitest", family: "js", exact: ["vitest"], prefixes: ["vitest/"] },
  { name: "jest", family: "js", exact: ["jest", "@jest/globals"], prefixes: ["@jest/"] },
  { name: "mocha", family: "js", exact: ["mocha"], prefixes: [] },
  { name: "jasmine", family: "js", exact: ["jasmine", "jasmine-core"], prefixes: [] },
  { name: "ava", family: "js", exact: ["ava"], prefixes: [] },
  { name: "tap", family: "js", exact: ["tap"], prefixes: [] },
  { name: "playwright", family: "js", exact: ["playwright", "@playwright/test"], prefixes: [] },
  { name: "cypress", family: "js", exact: ["cypress"], prefixes: [] },
  { name: "@testing-library/*", family: "js", exact: [], prefixes: ["@testing-library/"] },
  { name: "supertest", family: "js", exact: ["supertest"], prefixes: [] },
  { name: "testing", family: "go", exact: ["testing"], prefixes: [] },
  { name: "pytest", family: "py", exact: ["pytest"], prefixes: ["pytest."] },
  { name: "unittest", family: "py", exact: ["unittest"], prefixes: ["unittest."] },
  { name: "phpunit", family: "php", exact: [], prefixes: ["PHPUnit\\"] },
  { name: "junit", family: "jvm", exact: ["org.junit"], prefixes: ["org.junit.", "junit.framework."] },
];

export const matchesFramework = (fw: TestFramework, specifier: string): boolean => fw.exact.includes(specifier) || fw.prefixes.some((p) => specifier.startsWith(p));

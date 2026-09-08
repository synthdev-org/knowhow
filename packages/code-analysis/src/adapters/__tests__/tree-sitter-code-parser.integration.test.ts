// Integration test — REAL web-tree-sitter WASM runtime + REAL Tier 1 grammar packages, against
// a REALISTIC, un-trimmed source file per language (not the small purpose-built fixtures the
// unit test suite otherwise uses), per docs/plans/plan-code-ast-analysis.md Phase 2's Tests
// subsection: "proving the actual web-tree-sitter/grammar package behaves as the unit tests'
// [assumptions assumed], including that [the timeout mechanism] is a real method on the actual
// parser object (not just assumed from docs)." No network egress: every .wasm file ships inside
// its own npm package (same rationale as ../__tests__/grammar-smoke.integration.test.ts).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import { DEFAULT_TIMEOUT_MICROS, TreeSitterCodeParser } from "../tree-sitter-code-parser.js";

function loadRealisticFixture(language: string, name: string): string {
  return readFileSync(fileURLToPath(new URL(`./__fixtures__/realistic/${language}/${name}`, import.meta.url)), "utf8");
}

const REPO = "acme/monorepo";
const BRANCH = "main";

describe("TreeSitterCodeParser — real grammars against realistic, un-trimmed source files", () => {
  let parser: TreeSitterCodeParser;

  beforeAll(async () => {
    parser = new TreeSitterCodeParser();
    await Promise.all([
      parser.preloadLanguage("typescript"),
      parser.preloadLanguage("php"),
      parser.preloadLanguage("go"),
      parser.preloadLanguage("python"),
    ]);
  });

  it("parses a realistic TypeScript module: interfaces, a class with several methods, cross-file and same-file calls", () => {
    const content = loadRealisticFixture("typescript", "shopping-cart.ts");
    const path = "packages/commerce/src/shopping-cart.ts";
    const result = parser.parseFile({ content, language: "typescript", path, repo: REPO, branch: BRANCH, timeoutMicros: DEFAULT_TIMEOUT_MICROS });

    expect(result).not.toBeNull();
    const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);
    const byName = (name: string) => symbols.find((s) => s!.name === name)!;

    expect(byName("CartLine").kind).toBe("interface");
    expect(byName("ShoppingCart").kind).toBe("class");
    expect(byName("addProduct").kind).toBe("method");
    expect(byName("addProduct").qualifiedName).toBe(`${REPO}:${BRANCH}:${path}#ShoppingCart.addProduct`);

    // summarizeCart calls calculateSubtotal and calculateTax, both declared in this same file.
    expect(byName("summarizeCart").localCalls).toEqual(expect.arrayContaining(["calculateSubtotal", "calculateTax"]));

    // Cross-file imports are collected raw/unresolved (cross-file resolution is Phase 4/5).
    expect(result!.imports.map((i) => i.fromModule)).toEqual(expect.arrayContaining(["node:crypto", "./money", "./catalog"]));

    expect(symbols.length).toBeGreaterThan(8);
  });

  it("parses a realistic PHP module: namespaced class, interface, trait, constructor-promoted-style same-file calls", () => {
    const content = loadRealisticFixture("php", "OrderService.php");
    const path = "src/Orders/OrderService.php";
    const result = parser.parseFile({ content, language: "php", path, repo: REPO, branch: BRANCH, timeoutMicros: DEFAULT_TIMEOUT_MICROS });

    expect(result).not.toBeNull();
    const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);
    const byName = (name: string) => symbols.find((s) => s!.name === name)!;

    expect(byName("OrderService").kind).toBe("class");
    expect(byName("OrderResult").kind).toBe("interface");
    expect(byName("Loggable").kind).toBe("class"); // PHP traits report under the class capture (php.ts's documented convention)
    expect(byName("placeOrder").qualifiedName).toBe(`${REPO}:${BRANCH}:${path}#OrderService.placeOrder`);

    // placeOrder calls reserveStock/releaseStock/finalizeOrder, all declared in this same file.
    expect(byName("placeOrder").localCalls).toEqual(expect.arrayContaining(["reserveStock", "finalizeOrder"]));

    expect(result!.imports.map((i) => i.fromModule)).toEqual(
      expect.arrayContaining(["App\\Payments\\PaymentGateway", "App\\Payments\\Exceptions\\PaymentFailedException", "App\\Inventory\\InventoryRepository"]),
    );
  });

  it("parses a realistic Go module: struct + pointer-receiver methods, multiple imports, same-file calls", () => {
    const content = loadRealisticFixture("go", "inventory.go");
    const path = "internal/inventory/inventory.go";
    const result = parser.parseFile({ content, language: "go", path, repo: REPO, branch: BRANCH, timeoutMicros: DEFAULT_TIMEOUT_MICROS });

    expect(result).not.toBeNull();
    const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);
    const byName = (name: string) => symbols.find((s) => s!.name === name)!;

    expect(byName("Store").kind).toBe("class");
    expect(byName("Reserve").qualifiedName).toBe(`${REPO}:${BRANCH}:${path}#Store.Reserve`);
    expect(byName("Release").qualifiedName).toBe(`${REPO}:${BRANCH}:${path}#Store.Release`);

    // Snapshot calls the top-level describeItem helper declared in this same file.
    expect(byName("Snapshot").localCalls).toEqual(expect.arrayContaining(["describeItem"]));

    expect(result!.imports.map((i) => i.fromModule)).toEqual(expect.arrayContaining(["errors", "fmt", "sync"]));
  });

  it("parses a realistic Python module: two module-level classes, methods, cross-file relative imports", () => {
    const content = loadRealisticFixture("python", "order_service.py");
    const path = "app/orders/order_service.py";
    const result = parser.parseFile({ content, language: "python", path, repo: REPO, branch: BRANCH, timeoutMicros: DEFAULT_TIMEOUT_MICROS });

    expect(result).not.toBeNull();
    const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);
    const byName = (name: string) => symbols.find((s) => s!.name === name)!;

    expect(byName("OrderService").kind).toBe("class");
    expect(byName("place_order").qualifiedName).toBe(`${REPO}:${BRANCH}:${path}#OrderService.place_order`);
    expect(byName("reserve_stock").qualifiedName).toBe(`${REPO}:${BRANCH}:${path}#OrderService.reserve_stock`);

    expect(result!.imports.map((i) => i.fromModule)).toEqual(expect.arrayContaining(["logging", "dataclasses", "typing", "payments", "inventory"]));
  });

  it("all four Tier 1 grammars are real, loaded, and expose a working parser.parse({ progressCallback }) — the actual native cancellation mechanism this adapter relies on for its timeout guard (not just assumed from docs)", () => {
    for (const [language, fixtureLanguage, fixtureName] of [
      ["typescript", "typescript", "shopping-cart.ts"],
      ["php", "php", "OrderService.php"],
      ["go", "go", "inventory.go"],
      ["python", "python", "order_service.py"],
    ] as const) {
      const content = loadRealisticFixture(fixtureLanguage, fixtureName);
      const immediatelyCancelled = parser.parseFile({
        content,
        language,
        path: `smoke.${language}`,
        repo: REPO,
        branch: BRANCH,
        timeoutMicros: 1,
      });
      expect(immediatelyCancelled).toBeNull();
    }
  });
});

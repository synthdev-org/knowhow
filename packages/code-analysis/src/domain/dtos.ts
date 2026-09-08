// Plain data shapes crossing code-analysis/'s CodeParser port (architecture rule 10 — only
// plain data crosses a port). Frozen for this phase per
// docs/plans/plan-code-ast-analysis.md's Phase 2.

export interface CodeFileAnalysis {
  units: CodeUnit[]; // ordered; content feeds packUnits() exactly like
  // units.ts's splitIntoUnits(format, content) does today
  imports: ImportReference[]; // raw, UNRESOLVED
}

export interface CodeUnit {
  content: string; // unchanged contract vs. today's string[] unit shape
  symbol?: DeclaredSymbol; // absent for a unit with no top-level declaration
}

export type SymbolKind = "function" | "class" | "method" | "interface" | "type";

export interface DeclaredSymbol {
  kind: SymbolKind; // display/metadata only — entities.type stays 'symbol'
  name: string; // bare name as written, e.g. "calculate"
  qualifiedName: string; // e.g. "acme/monorepo:main:packages/pricing/calc.go#Calculate"
  // — becomes entities.name (see Phase 3, "Entity identity" —
  // includes repo+branch, not just path, since a bare path alone is
  // NOT collision-safe across repos/branches in the same tenant)
  localCalls: string[]; // bare names called, resolved only within this file's own
  // declared symbols
}

export interface ImportReference {
  importedName: string;
  fromModule: string; // raw module specifier as written, e.g. "./pricing-engine"
  usedBy: string[]; // qualifiedNames of symbols in THIS file that reference it
}

// A small synthetic hexagonal monorepo for the Propose-and-Measure unit tests: six packages p0..p5, each with a
// domain, app and adapters directory. Not part of the barrel. Every violation is deliberate and countable:
//   - p5's domain imports `express` (1 of 6 domain files imports a third-party module);
//   - adapters import `pg` (6 of 6) and the domain through a relative path;
//   - PgStore (adapters) implements the domain's `ModelPort` (same package); UseCase has no base type.
import type { CodeFileAnalysis } from "@knowhow/code-analysis";

import { buildHypothesisCorpus, type HypothesisCorpus } from "../domain/hypothesis-corpus.js";
import type { RepoFile } from "../domain/dtos.js";
import { unitRootsFrom, workspacePackagesFrom } from "../domain/workspace-packages.js";

type Unit = CodeFileAnalysis["units"][number];
export const unit = (kind: "class" | "interface" | "function" | "type", name: string, header = ""): Unit => ({ content: `${header || `${kind} ${name}`} {}`, symbol: { kind, name, qualifiedName: `r:b:p#${name}`, localCalls: [] } });
export const analysis = (units: Unit[], imports: { name: string; from: string }[] = []): CodeFileAnalysis => ({ units, imports: imports.map((i) => ({ importedName: i.name, fromModule: i.from, usedBy: [] })) });
export const file = (path: string, content = "", a?: CodeFileAnalysis, language = "typescript"): RepoFile => ({ path, language, content, ...(a ? { analysis: a } : {}) });

export function syntheticRepo(packages = 6): RepoFile[] {
  const out: RepoFile[] = [];
  for (let i = 0; i < packages; i++) {
    const p = `packages/p${i}`;
    out.push(file(`${p}/package.json`, `{"name":"@x/p${i}"}`, undefined, "json"));
    out.push(file(`${p}/src/index.ts`, `export * from "./domain/model.js";\n`, analysis([]), "typescript"));
    out.push(file(`${p}/src/domain/model.ts`, `export interface ModelPort {}\nexport class Model {}\n`, analysis([unit("interface", "ModelPort"), unit("class", "Model")], i === 5 ? [{ name: "Router", from: "express" }] : [])));
    out.push(file(`${p}/src/domain/model.test.ts`, "", analysis([])));
    out.push(file(`${p}/src/app/use-case.ts`, `export class UseCase {}\n`, analysis([unit("class", "UseCase")], [{ name: "Model", from: "../domain/model.js" }, { name: "fs", from: "node:fs" }])));
    out.push(
      file(`${p}/src/adapters/pg-store.ts`, `export class PgStore implements ModelPort {}\n`, analysis([unit("class", "PgStore", "class PgStore implements ModelPort")], [{ name: "Pool", from: "pg" }, { name: "ModelPort", from: "../domain/model.js" }])),
    );
  }
  return out;
}

export function syntheticCorpus(files: RepoFile[] = syntheticRepo()): HypothesisCorpus {
  return buildHypothesisCorpus(files, unitRootsFrom(files), workspacePackagesFrom(files));
}

// Dependency-injection containers (plan entries 16/38 "DI container"). Data only; see `library-entry.ts`. `@nestjs/common` alone is a
// web framework: it counts only in a file that also uses `@Injectable(`.
import type { LibraryEntry } from "./library-entry.js";

export const DI_CONTAINER_LABEL = "a dependency-injection container";
export const DI_CONTAINER: readonly LibraryEntry[] = [
  { name: "inversify", family: "js", specs: ["inversify"] },
  { name: "tsyringe", family: "js", specs: ["tsyringe"] },
  { name: "awilix", family: "js", specs: ["awilix"] },
  { name: "typedi", family: "js", specs: ["typedi"] },
  { name: "@nestjs/common", family: "js", specs: ["@nestjs/common"], gate: "@Injectable(" },
  { name: "github.com/google/wire", family: "go", specs: ["github.com/google/wire"] },
  { name: "go.uber.org/dig", family: "go", specs: ["go.uber.org/dig"] },
];

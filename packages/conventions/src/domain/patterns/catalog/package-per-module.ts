import type { PatternSignature } from "../engine.js";
import { customSignal, itemSignal, atLeast, sharePct } from "../signal.js";
import { MOST } from "./signals.js";

const WORKSPACE = customSignal({ id: "workspace.tool", family: "workspace", required: true, phrase: "workspace tool configuration files detected", resolve: (l) => (l.frameworkCount("workspace") > 0 ? { n: l.frameworkCount("workspace"), itemIds: [] } : undefined), test: atLeast(1) });
const BARREL = itemSignal({ id: "entry.has-barrel", family: "entry", phrase: "packages with an index file at their root, src or lib", nonDiscoverable: false, item: "package:has-barrel", test: sharePct(MOST) });
const DECLARED = itemSignal({ id: "entry.declared", family: "entry", phrase: "workspace packages that declare a public entry in their manifest", item: "monorepo:packages-with-declared-entry", test: sharePct(MOST) });
const DEPS = itemSignal({ id: "deps.declared-in-manifest", family: "deps", phrase: "package-to-package import pairs declared in the importing manifest", item: "monorepo:imports-declared-in-manifest", test: sharePct(90) });
const TESTS = itemSignal({ id: "tests.has-tests", family: "tests", phrase: "packages with at least one test file", nonDiscoverable: false, item: "package:has-tests", test: sharePct(MOST) });

export const packagePerModulePattern: PatternSignature = { id: "package-per-module", label: "Package per module workspace", minFamilies: 3, minWeight: 4, signals: [WORKSPACE, BARREL, DECLARED, DEPS, TESTS] };

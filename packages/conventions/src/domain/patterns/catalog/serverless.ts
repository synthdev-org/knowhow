import type { PatternSignature } from "../engine.js";
import { atLeast, customSignal, itemSignal, sharePct } from "../signal.js";
import { MOST } from "./signals.js";

const CONFIG = customSignal({ id: "config.serverless", family: "config", required: true, phrase: "serverless or edge-function configuration files detected", resolve: (l) => (l.frameworkCount("serverless") > 0 ? { n: l.frameworkCount("serverless"), itemIds: [] } : undefined), test: atLeast(1) });
const STRUCTURE = itemSignal({ id: "structure.one-handler", family: "structure", weight: 2, required: true, phrase: "handler source files in function directories that export exactly one request handler", item: "serverless:handler-files-exporting-one-handler", test: sharePct(MOST) });
const WIRING = itemSignal({ id: "wiring.config-resolves", family: "wiring", phrase: "function entries in deployment config that point at an existing source file", item: "serverless:config-handlers-resolving-to-files", test: sharePct(90) });

export const serverlessPattern: PatternSignature = { id: "serverless", label: "Serverless, function per handler", minFamilies: 3, minWeight: 4, signals: [CONFIG, STRUCTURE, WIRING] };

import type { PatternSignature } from "../engine.js";
import { itemSignal, sharePct } from "../signal.js";
import { MOST, PURITY_CONFINED } from "./signals.js";

const SHAPE = itemSignal({ id: "shape.adapter-implementer", family: "shape", weight: 2, required: true, phrase: "repository-named interfaces with an implementing class in a different directory role", item: "repository:named-interfaces-with-adapter-implementer", test: sharePct(MOST, 3) });
const DOUBLE = itemSignal({ id: "testability.test-double", family: "testability", phrase: "repository-named interfaces with an in-memory or fake implementing class in test code", item: "repository:named-interfaces-with-test-double", test: sharePct(50) });

export const repositoryPattern: PatternSignature = { id: "repository", label: "Repository", minFamilies: 2, minWeight: 3, signals: [SHAPE, DOUBLE, PURITY_CONFINED] };

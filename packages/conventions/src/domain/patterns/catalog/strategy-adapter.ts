import type { PatternSignature } from "../engine.js";
import { atLeast, itemSignal, sharePct } from "../signal.js";
import { MOST } from "./signals.js";

const SHAPE = itemSignal({ id: "shape.three-implementers", family: "shape", weight: 2, required: true, phrase: "implemented interfaces with three or more implementing classes, counted over source files inside workspace packages", item: "strategy:interfaces-with-three-or-more-implementers", test: atLeast(1) });
const BREADTH = itemSignal({ id: "breadth.multiple-implementers", family: "breadth", phrase: "implemented interfaces with two or more implementing classes, counted over source files inside workspace packages", item: "strategy:interfaces-with-multiple-implementers", test: sharePct(30) });
const WIRING = itemSignal({ id: "wiring.outside-own-package", family: "wiring", phrase: "instantiations of interface-implementing classes made from another package, counted over source files inside workspace packages", item: "compose:instantiations-outside-own-package", test: sharePct(MOST) });

export const strategyAdapterPattern: PatternSignature = { id: "strategy-adapter", label: "Strategy or adapter", minFamilies: 2, minWeight: 3, signals: [SHAPE, BREADTH, WIRING] };

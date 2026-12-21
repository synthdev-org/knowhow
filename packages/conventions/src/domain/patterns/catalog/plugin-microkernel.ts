import type { PatternSignature } from "../engine.js";
import { atLeast, itemSignal, sharePct } from "../signal.js";
import { COMPOSE_TOP, MOST } from "./signals.js";

const SPI = itemSignal({ id: "spi.three-package-interface", family: "spi", weight: 2, required: true, phrase: "implemented interfaces implemented by classes in three or more other packages", item: "plugin:interfaces-implemented-in-three-or-more-packages", test: atLeast(1) });
const GROUPING = itemSignal({ id: "grouping.sibling-packages", family: "grouping", phrase: "packages implementing a repo-declared interface that three or more packages implement, that sit in a directory with at least 3 sibling packages", item: "plugin:implementing-packages-sharing-parent-dir", test: sharePct(MOST) });
const BREADTH = itemSignal({ id: "breadth.three-implementers", family: "breadth", phrase: "implemented interfaces with three or more implementing classes", item: "strategy:interfaces-with-three-or-more-implementers", test: atLeast(1) });

export const pluginMicrokernelPattern: PatternSignature = { id: "plugin-microkernel", label: "Plugin or microkernel", minFamilies: 3, minWeight: 4, signals: [SPI, GROUPING, COMPOSE_TOP, BREADTH] };

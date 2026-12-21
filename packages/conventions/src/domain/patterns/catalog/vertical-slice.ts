import type { PatternSignature } from "../engine.js";
import { bestOf, customSignal, itemSignal, sharePct } from "../signal.js";
import { MOST } from "./signals.js";

const STRUCTURE = itemSignal({ id: "structure.own-layers", family: "structure", weight: 2, required: true, phrase: "feature directories with their own layer-named subdirectories or role-suffixed files", nonDiscoverable: false, item: "slice:features-with-own-layers", test: sharePct(MOST) });
const ISOLATION = customSignal({
  id: "isolation.feature-edges",
  family: "isolation",
  phrase: "imports between sibling features through the feature index, or sibling feature pairs importing one way only",
  resolve: bestOf(["slice:cross-feature-imports-via-feature-index", "slice:feature-pairs-with-one-way-imports"], sharePct(MOST)),
  test: sharePct(MOST),
});
const TESTS = itemSignal({ id: "tests.own-tests", family: "tests", phrase: "feature directories with their own test files", nonDiscoverable: false, item: "slice:features-with-own-tests", test: sharePct(MOST) });

export const verticalSlicePattern: PatternSignature = { id: "vertical-slice", label: "Vertical slice", minFamilies: 3, minWeight: 4, signals: [STRUCTURE, ISOLATION, TESTS] };

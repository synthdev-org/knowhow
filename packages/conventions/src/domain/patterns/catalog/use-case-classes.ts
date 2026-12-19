import type { PatternSignature } from "../engine.js";
import { itemSignal, sharePct } from "../signal.js";
import { MOST } from "./signals.js";

const SHAPE = itemSignal({ id: "shape.single-public-method", family: "shape", weight: 2, required: true, phrase: "application-layer classes with exactly one public method", item: "usecase:app-classes-with-single-public-method", test: sharePct(50) });
const NAMING = itemSignal({ id: "naming.entry-method", family: "naming", phrase: "single-method classes whose method is named execute, handle, run, invoke, call or perform", item: "usecase:single-method-classes-with-entry-name", test: sharePct(MOST) });
const FILING = itemSignal({ id: "filing.one-class-per-file", family: "filing", phrase: "application-layer files declaring a class that declare exactly one", item: "usecase:app-files-with-single-class", test: sharePct(MOST) });

export const useCaseClassesPattern: PatternSignature = { id: "use-case-classes", label: "Use-case classes", minFamilies: 3, minWeight: 4, signals: [SHAPE, NAMING, FILING] };

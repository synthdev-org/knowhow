import type { PatternSignature } from "../engine.js";
import { atLeast, itemSignal, sharePct } from "../signal.js";

const SHAPE = itemSignal({ id: "shape.takes-own-interface", family: "shape", weight: 2, required: true, phrase: "interface-implementing classes that take an instance of an interface they implement as a constructor parameter, at least 3", item: "decorator:implementers-taking-own-interface", test: atLeast(3) });
const NAMING = itemSignal({ id: "naming.wrapper-name", family: "naming", phrase: "wrapping classes with a name containing Decorator, Wrapper, Proxy, Instrumented, Logging, Caching, Retrying, Tracing, Metered or Cached", item: "decorator:wrapping-classes-with-wrapper-name", test: sharePct(50) });

export const decoratorWrapperPattern: PatternSignature = { id: "decorator-wrapper", label: "Decorator or wrapper", minFamilies: 2, minWeight: 3, signals: [SHAPE, NAMING] };

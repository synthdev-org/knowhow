import type { PatternSignature } from "../engine.js";
import { customSignal, itemSignal, atLeast, bestOf, sharePct } from "../signal.js";
import { MOST } from "./signals.js";

const MODEL_SIDE = new Set(["models", "model"]);
const CONTROLLER_SIDE = new Set(["controllers", "presenters", "viewmodels"]);
const MIN_FILES = 3;

const MODELS = itemSignal({ id: "roles.models", family: "roles", required: true, phrase: "source files in a models directory, at least 3", nonDiscoverable: false, item: "roles:files-in-role:models", test: atLeast(MIN_FILES) });
const VIEWS = itemSignal({ id: "roles.views", family: "roles", required: true, phrase: "source files in a views directory, at least 3", nonDiscoverable: false, item: "roles:files-in-role:views", test: atLeast(MIN_FILES) });
/** MVC (controllers), MVP (presenters) or MVVM (view-models): the one with the most files. */
const CONTROLLER_ROLE = customSignal({
  id: "roles.controller-side",
  family: "roles",
  weight: 2,
  required: true,
  phrase: "source files in a controllers, presenters or viewmodels directory, at least 3",
  nonDiscoverable: false,
  resolve: (l) => {
    const hits = l.all(/^roles:files-in-role:(?:controllers|presenters|viewmodels)$/);
    const top = hits.reduce<(typeof hits)[number] | undefined>((b, i) => (b === undefined || i.numerator > b.numerator ? i : b), undefined);
    return top ? { n: top.numerator, m: top.denominator, itemIds: [top.id] } : undefined;
  },
  test: atLeast(MIN_FILES),
});
const DIRECTION = customSignal({
  id: "direction.controller-to-model",
  family: "direction",
  weight: 2,
  phrase: "import edges between controller-side and model directories that go from the controller side to the model",
  resolve: (l) => {
    let toModel = 0;
    let total = 0;
    for (const p of l.layerLayering?.pairs ?? []) {
      const [aModel, bModel] = [MODEL_SIDE.has(p.a), MODEL_SIDE.has(p.b)];
      const [aCtl, bCtl] = [CONTROLLER_SIDE.has(p.a), CONTROLLER_SIDE.has(p.b)];
      if (aCtl && bModel) (toModel += p.aToB, total += p.aToB + p.bToA);
      else if (bCtl && aModel) (toModel += p.bToA, total += p.aToB + p.bToA);
    }
    return total === 0 ? undefined : { n: toModel, m: total, itemIds: [] };
  },
  test: sharePct(90, 5),
});
const NAMING = customSignal({
  id: "naming.controller-suffix",
  family: "naming",
  phrase: "classes in controller-side directories named with the matching Controller, Presenter or ViewModel suffix",
  resolve: bestOf([/^naming:class-suffix:(?:controllers|presenters|viewmodels):(?:Controller|Presenter|ViewModel)$/], sharePct(MOST)),
  test: sharePct(MOST),
});

export const mvcPattern: PatternSignature = { id: "mvc", label: "MVC, MVP or MVVM", minFamilies: 3, minWeight: 5, signals: [MODELS, VIEWS, CONTROLLER_ROLE, DIRECTION, NAMING] };

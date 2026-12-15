// lexlegis law (stateful property test) for the container indexing policy resolver
// (docs/plans/plan-container-indexing-policy.md "Resolution contract"). The model is the
// plain first-defined-wins rule; the law checks the real resolver against it after every step.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { resolveEffectivePolicy, sourcePolicyDefault, type PolicyLayer } from "../packages/indexing/src/domain/container-indexing-policy.ts";

type Field = keyof PolicyLayer;
const FIELDS: Field[] = ["llmEnrichment", "layer2Enabled", "layer4Enabled"];
const LAYERS = ["container", "project", "tenant"] as const;
type LayerName = (typeof LAYERS)[number];
const VALUES = ["true", "false", "inherit"] as const;

class EffectivePolicyLaw extends Law {
  layers: Record<LayerName, PolicyLayer> = { container: {}, project: {}, tenant: {} };
  source = "code";

  given() {
    this.layers = { container: {}, project: {}, tenant: {} };
    this.source = "code";
  }

  actions() {
    return [
      action(
        "setField",
        { layer: Gen.choice([...LAYERS]), field: Gen.choice(FIELDS), value: Gen.choice([...VALUES]) },
        ({ layer, field, value }) => {
          if (value === "inherit") delete this.layers[layer][field];
          else this.layers[layer][field] = value === "true";
        },
      ),
      action("changeSource", { source: Gen.choice(["code", "confluence", "slack", "github"]) }, ({ source }) => {
        this.source = source;
      }),
    ];
  }

  check(c: C) {
    const base = sourcePolicyDefault(this.source);
    const eff = resolveEffectivePolicy({ ...this.layers, sourceDefault: base });
    const first = (f: Field): boolean => [this.layers.container, this.layers.project, this.layers.tenant, base].map((l) => l[f]).find((v) => v !== undefined)!;
    c.verify(eff.llmEnrichment === first("llmEnrichment"), "master switch is not the first defined value");
    c.verify(eff.layer2Requested === first("layer2Enabled") && eff.layer4Requested === first("layer4Enabled"), "requested flags are not first-defined-wins");
    c.verify(!eff.llmEnrichment ? !eff.layer2Enabled && !eff.layer4Enabled : true, "master off but a gated layer is enabled");
    c.verify(eff.layer2Enabled === (eff.llmEnrichment && eff.layer2Requested), "layer2 gate wrong");
    c.verify(eff.layer4Enabled === (eff.llmEnrichment && eff.layer4Requested), "layer4 gate wrong");
  }
}

lawTest(() => new EffectivePolicyLaw());

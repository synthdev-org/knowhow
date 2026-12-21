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
  /** Does a project own the container? (Phase 4: then the container layer may only narrow, D15.) */
  projectOwns = false;

  given() {
    this.layers = { container: {}, project: {}, tenant: {} };
    this.source = "code";
    this.projectOwns = false;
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
      action("setProjectOwns", { owns: Gen.bool() }, ({ owns }) => {
        this.projectOwns = owns;
      }),
      action("changeSource", { source: Gen.choice(["code", "confluence", "slack", "github"]) }, ({ source }) => {
        this.source = source;
      }),
    ];
  }

  check(c: C) {
    const base = sourcePolicyDefault(this.source);
    const eff = resolveEffectivePolicy({ ...this.layers, project: this.projectOwns ? this.layers.project : undefined, sourceDefault: base });
    const firstOf = (chain: PolicyLayer[], f: Field): boolean => chain.map((l) => l[f]).find((v) => v !== undefined)!;
    const { container, project, tenant } = this.layers;
    // Without a project: plain first-defined-wins. With one: the container may only turn a field OFF (D15), so the
    // value is the project > tenant > source chain, forced off by a container "false".
    const first = (f: Field): boolean =>
      this.projectOwns
        ? container[f] === false
          ? false
          : firstOf([project, tenant, base], f)
        : firstOf([container, tenant, base], f);
    c.verify(eff.llmEnrichment === first("llmEnrichment"), "master switch is not the expected value");
    c.verify(eff.layer2Requested === first("layer2Enabled") && eff.layer4Requested === first("layer4Enabled"), "requested flags are not as expected");
    if (this.projectOwns) {
      for (const f of FIELDS) {
        c.verify(!(container[f] === true && !firstOf([project, tenant, base], f) && (f === "llmEnrichment" ? eff.llmEnrichment : f === "layer2Enabled" ? eff.layer2Requested : eff.layer4Requested)), `a container override re-enabled ${f} that the project chain turned off`);
      }
    }
    c.verify(!eff.llmEnrichment ? !eff.layer2Enabled && !eff.layer4Enabled : true, "master off but a gated layer is enabled");
    c.verify(eff.layer2Enabled === (eff.llmEnrichment && eff.layer2Requested), "layer2 gate wrong");
    c.verify(eff.layer4Enabled === (eff.llmEnrichment && eff.layer4Requested), "layer4 gate wrong");
  }
}

lawTest(() => new EffectivePolicyLaw());

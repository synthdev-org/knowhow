// lexlegis law (plan-agent-memory.md Phase 4, LL10/LL11): the admin edge converts USD to integer micro-USD
// without float drift and round-trips every amount with up to 6 decimals.
import { microToUsd, usdToMicro } from "../packages/admin/src/screens/memory-costing/usd.ts";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

class UsdLaw extends Law {
  problems: string[] = [];
  given() {
    this.problems = [];
  }
  actions() {
    return [
      action("convert", { whole: Gen.int(0, 10_000_000), frac: Gen.int(0, 999_999), digits: Gen.int(0, 6) }, async ({ whole, frac, digits }) => {
        // A decimal string with `digits` decimals; the exact integer micro value is computed with integer arithmetic only.
        const fracStr = String(frac).padStart(6, "0").slice(0, digits);
        const text = digits === 0 ? String(whole) : `${whole}.${fracStr}`;
        const exact = whole * 1_000_000 + (digits === 0 ? 0 : Number(fracStr.padEnd(6, "0")));
        if (exact > 1e13) return; // above the validator cap; the server rejects it (covered by the domain unit tests)
        const micro = usdToMicro(text);
        if (micro !== exact) this.problems.push(`${text} -> ${micro}, want ${exact}`);
        if (usdToMicro(microToUsd(micro)) !== micro) this.problems.push(`round trip broke for ${micro}`);
        if (Number(microToUsd(micro)) * 1_000_000 !== micro && Math.round(Number(microToUsd(micro)) * 1_000_000) !== micro) this.problems.push(`display drift ${micro}`);
      }),
    ];
  }
  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}
lawTest(() => new UsdLaw());


import { describe, expect, it, vi } from "vitest";

import { ProvisionWikiIngress } from "./provision-wiki-ingress.js";
import type { WikiIngressIssuer } from "../domain/wiki-ingress-issuer.js";

describe("ProvisionWikiIngress", () => {
  it("delegates straight to the injected WikiIngressIssuer, returning its result verbatim", async () => {
    const provision = vi.fn(async () => ({ id: "ingress-1", tenantId: "t-1", ingressKey: "acme" }));
    const wikiIngressIssuer: WikiIngressIssuer = { provision };

    const useCase = new ProvisionWikiIngress({ wikiIngressIssuer });
    const result = await useCase.execute({ tenantId: "t-1", ingressKey: "acme", sharedSecret: "shh" });

    expect(provision).toHaveBeenCalledWith({ tenantId: "t-1", ingressKey: "acme", sharedSecret: "shh" });
    expect(result).toEqual({ id: "ingress-1", tenantId: "t-1", ingressKey: "acme" });
  });
});

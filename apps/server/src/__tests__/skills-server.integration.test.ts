// The one integration test the skills server owns: real socket, real file.
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { createSkillsServer } from "../bootstrap/skills-server.js";

const skillFile = fileURLToPath(new URL("../../public/skills/knowhow/SKILL.md", import.meta.url));

const installFile = fileURLToPath(new URL("../../public/install.sh", import.meta.url));

it("serves the shipped skill over HTTP", async () => {
  const { server, close } = createSkillsServer({ skillFile, installFile });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/skills/knowhow/SKILL.md`);
    expect(await res.text()).toBe(readFileSync(skillFile, "utf8"));
    // No base URL configured, so the served installer equals the shipped file.
    const install = await fetch(`http://127.0.0.1:${port}/install.sh`);
    expect(await install.text()).toBe(readFileSync(installFile, "utf8"));
  } finally {
    await close();
  }
});

import { describe, expect, it } from "vitest";

import { GetInstallStatus } from "./get-install-status.js";
import { fakeUserRepository } from "./test-support.js";

describe("GetInstallStatus.execute", () => {
  it("reports an install with no user as unclaimed", async () => {
    const useCase = new GetInstallStatus({ userRepository: fakeUserRepository({ anyUserExists: false }) });
    await expect(useCase.execute()).resolves.toEqual({ claimed: false });
  });

  it("reports an install with any user as claimed", async () => {
    const useCase = new GetInstallStatus({ userRepository: fakeUserRepository({ anyUserExists: true }) });
    await expect(useCase.execute()).resolves.toEqual({ claimed: true });
  });
});

// `GET /install`'s use case (docs/plans/plan-first-run.md Phase 1): is this
// install claimed? "Claimed" means any accounts.user row exists.

import type { UserRepository } from "../domain/user-repository.js";

export class GetInstallStatus {
  constructor(private readonly deps: { userRepository: Pick<UserRepository, "anyUserExists"> }) {}

  async execute(): Promise<{ claimed: boolean }> {
    return { claimed: await this.deps.userRepository.anyUserExists() };
  }
}

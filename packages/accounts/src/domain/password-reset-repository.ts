// Driven port (architecture rule 3). Sole owner of `accounts.password_reset`
// reads/writes (architecture rule 11).

import type { NewPasswordReset, PasswordReset } from "./password-reset.js";

export interface PasswordResetRepository {
  insert(input: NewPasswordReset): Promise<PasswordReset>;

  /**
   * Bootstrapping resolution path (no tenant context yet — same reasoning as
   * `UserRepository.findByEmail`). Deliberately no `tenantID` param.
   */
  findByTokenHash(tokenHash: Buffer): Promise<PasswordReset | null>;

  markUsed(tenantID: string, id: string): Promise<void>;
}

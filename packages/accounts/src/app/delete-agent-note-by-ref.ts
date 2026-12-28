// Admin delete-by-ref (spec-shared-memory.md D6): pushes a delete for `<authorUuid>/<key>` on the admin's own tenant.
// It never reads the note body and uses no viewer, so an admin can remove a private note without being able to see it.
// Review S4: the acting admin is recorded on the audit line and counted (`memory_admin_delete_total{outcome}`).
import type { MetricCounter } from "../domain/authentication-method.js";
import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { AgentNoteDeleter } from "../domain/agent-note-ports.js";
import type { Role } from "../domain/role.js";

export interface DeleteAgentNoteByRefInput {
  actingRole: Role;
  /** The acting admin's user id (from the session), for the audit line only. */
  actingUserId: string;
  tenantId: string;
  authorUuid: string;
  key: string;
}

export class DeleteAgentNoteByRef {
  constructor(private readonly deps: { deleter: AgentNoteDeleter; /** `memory_admin_delete_total{outcome=ok|error}` */ adminDeletes?: MetricCounter }) {}

  async execute(input: DeleteAgentNoteByRefInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "delete", "AgentNote");
    try {
      await this.deps.deleter.deleteByRef(input.tenantId, `${input.authorUuid}/${input.key}`);
    } catch (error) {
      this.deps.adminDeletes?.add(1, { outcome: "error" });
      throw error;
    }
    this.deps.adminDeletes?.add(1, { outcome: "ok" });
    console.info("accounts.agent_note_deleted_by_admin", { tenantId: input.tenantId, actingUserId: input.actingUserId, authorUuid: input.authorUuid, key: input.key });
  }
}

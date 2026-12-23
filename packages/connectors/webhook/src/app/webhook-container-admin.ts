// WebhookContainerAdminService — the concrete `WebhookContainerAdmin`
// implementation `accounts/app`'s Phase 3 wrappers depend on
// (plan-deliver-webhook-connector.md Phase 2 Handoff: "`WebhookContainerAdmin`
// freezes as the door `accounts/app` calls through"). Composes
// `CreateWebhookContainer`/`UpdateWebhookContainer`/`DisableWebhookContainer`
// (architecture rule 8 — composition over inheritance/merging) rather than
// folding their validation logic into one class; each still owns its own
// write-time validation exactly as documented in its own file. This class
// holds no logic of its own beyond delegating `create`/`update`/`disable` to
// the matching use case's `execute` method.

import { CreateWebhookContainer } from "./create-webhook-container.js";
import { DisableWebhookContainer } from "./disable-webhook-container.js";
import { UpdateWebhookContainer } from "./update-webhook-container.js";
import type {
  CreateWebhookContainerInput,
  DisableWebhookContainerInput,
  UpdateWebhookContainerInput,
  WebhookContainerAdmin,
} from "../domain/webhook-container-admin.js";
import type { WebhookContainer } from "../domain/webhook-container.js";
import type { WebhookContainerStore } from "../domain/webhook-container-store.js";
import type { SigningSecretCipher } from "../domain/signing-secret-cipher.js";

export interface WebhookContainerAdminServiceDeps {
  // "findById" (plan-webhook-completion.md Phase 4) — UpdateWebhookContainer
  // now needs a read of the current row before writing (see that file's own
  // header comment).
  webhookContainerStore: Pick<WebhookContainerStore, "insert" | "update" | "disable" | "findById">;
  /** plan-webhook-completion.md Phase 2 — threaded straight through to both
   *  `CreateWebhookContainer`/`UpdateWebhookContainer`, the only two use
   *  cases in this module that ever call `.encrypt()`. */
  signingSecretCipher: Pick<SigningSecretCipher, "encrypt">;
  /** Threaded to `CreateWebhookContainer` (spec-agent-notes.md D2): container names that may not be created. */
  reservedContainerRefs?: readonly string[];
}

export class WebhookContainerAdminService implements WebhookContainerAdmin {
  private readonly createUseCase: CreateWebhookContainer;
  private readonly updateUseCase: UpdateWebhookContainer;
  private readonly disableUseCase: DisableWebhookContainer;

  constructor(deps: WebhookContainerAdminServiceDeps) {
    this.createUseCase = new CreateWebhookContainer(deps);
    this.updateUseCase = new UpdateWebhookContainer(deps);
    this.disableUseCase = new DisableWebhookContainer(deps);
  }

  // Both use cases above are constructed from the SAME `deps` object
  // (structural — each only picks the narrow slice it declares in its own
  // `*Deps` interface, e.g. `Pick<WebhookContainerStore, "insert">` for
  // create), so `signingSecretCipher` above is satisfied once here rather
  // than duplicated per use case.

  create(input: CreateWebhookContainerInput): Promise<WebhookContainer> {
    return this.createUseCase.execute(input);
  }

  update(input: UpdateWebhookContainerInput): Promise<WebhookContainer> {
    return this.updateUseCase.execute(input);
  }

  disable(input: DisableWebhookContainerInput): Promise<void> {
    return this.disableUseCase.execute(input);
  }
}

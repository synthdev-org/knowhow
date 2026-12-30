// Production `EmailSender` for v1 (architecture rule 3). Per
// spec-accounts.md's "Composition root wiring" / Decision log #15: "v1 wires
// a structured-logging dev adapter... enough to build and test every use
// case end to end." A real provider (SES, Postmark, Resend, ...) is chosen
// when the HTTP transport ships (Non-goals) — this adapter never sends
// anything over the network and never throws.

import type { EmailSender } from "../../domain/email-sender.js";

export class LoggingEmailSender implements EmailSender {
  send(to: string, template: "invitation" | "password_reset", data: Record<string, string>): Promise<void> {
    console.log(
      `[accounts:email] ${JSON.stringify({ to, template, data })}`,
    );
    return Promise.resolve();
  }
}

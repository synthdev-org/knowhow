// Driven port (architecture rule 3). Per design principle 3: infrastructure
// seam over the delivery mechanism — a real second implementation is
// plausible (SES, Postmark, Resend, ...). v1 wires a structured-logging dev
// adapter (spec-accounts.md "Composition root wiring", Decision log #15); a
// concrete provider adapter is chosen when the HTTP transport ships.

export interface EmailSender {
  send(to: string, template: "invitation" | "password_reset", data: Record<string, string>): Promise<void>;
}

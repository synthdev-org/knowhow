import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LoggingEmailSender } from "./logging-email-sender.js";

describe("LoggingEmailSender", () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
  });

  it("resolves without throwing for an invitation email", async () => {
    const sender = new LoggingEmailSender();

    await expect(
      sender.send("teammate@example.com", "invitation", { inviteUrl: "https://example.com/invite/abc" }),
    ).resolves.toBeUndefined();
  });

  it("resolves without throwing for a password_reset email", async () => {
    const sender = new LoggingEmailSender();

    await expect(
      sender.send("user@example.com", "password_reset", { resetUrl: "https://example.com/reset/xyz" }),
    ).resolves.toBeUndefined();
  });

  it("logs a structured line prefixed [accounts:email]", async () => {
    const sender = new LoggingEmailSender();

    await sender.send("user@example.com", "invitation", { inviteUrl: "https://example.com/invite/abc" });

    expect(consoleLogSpy).toHaveBeenCalledTimes(1);
    const [line] = consoleLogSpy.mock.calls[0] as [string];
    expect(line.startsWith("[accounts:email] ")).toBe(true);

    const payload = JSON.parse(line.slice("[accounts:email] ".length));
    expect(payload).toEqual({
      to: "user@example.com",
      template: "invitation",
      data: { inviteUrl: "https://example.com/invite/abc" },
    });
  });
});

/** CAL-074 — the mail server's settings come from the stored keys, read for each email. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Transporter } from "nodemailer";

const h = vi.hoisted(() => ({ stored: {} as Record<string, string>, broken: "" }));
vi.mock("../config.js", () => ({
  getServiceSecret: async (name: string) => {
    if (name === h.broken) throw new Error("the database is down: secret-value");
    if (name in h.stored) return h.stored[name];
    throw Object.assign(new Error(name), { name: "SecretNotFoundError" });
  },
}));

import { mailServer } from "../lib/mailServer.js";
import { sendEmail } from "../lib/email.js";
import { outcomeOf } from "../lib/emailClaim.js";

const options = (t: Transporter) => t.options as Record<string, unknown>;

beforeEach(() => {
  h.stored = { SMTP_HOST: "mail.test", SMTP_PORT: "465", SMTP_USER: "u", SMTP_PASS: "old", SMTP_FROM: "Callora <a@callora.test>" };
  h.broken = "";
});

describe("mailServer", () => {
  it("uses the stored settings, and a new password for the next email", async () => {
    const first = (await mailServer())!;
    expect(options(first.transporter)).toMatchObject({ host: "mail.test", port: 465, secure: true, auth: { user: "u", pass: "old" } });
    expect(first.from).toBe("Callora <a@callora.test>");
    h.stored.SMTP_PASS = "new";
    expect(options((await mailServer())!.transporter)).toMatchObject({ auth: { pass: "new" } });
  });

  it("without a port, a login or a sender: 587, no login, our own address", async () => {
    vi.stubEnv("EMAIL_FROM", "");
    h.stored = { SMTP_HOST: "mail.test" };
    const server = (await mailServer())!;
    expect(options(server.transporter)).toMatchObject({ port: 587, secure: false });
    expect(options(server.transporter).auth).toBeUndefined();
    expect(server.from).toContain("noreply@callora.ai");
    vi.unstubAllEnvs();
  });

  it("without a host: not configured, nothing sent", async () => {
    vi.spyOn(console, "warn").mockReturnValue();
    h.stored = {};
    expect(await mailServer()).toBeNull();
    expect(await sendEmail({ to: "x@y.test", subject: "s", html: "h" })).toBe(false);
  });

  it.each([["SMTP_PORT", "99999"], ["SMTP_PORT", "0"], ["SMTP_PORT", "smtp"], ["SMTP_FROM", "Callora"]])(
    "%s %s: certainly not sent, before a connection is made",
    async (name, value) => {
      vi.spyOn(console, "error").mockReturnValue();
      h.stored[name] = value;
      const err = await sendEmail({ to: "x@y.test", subject: "s", html: "h" }).catch((e: unknown) => e);
      expect(err).toMatchObject({ name: "MailSettingsError" });
      expect(outcomeOf(err)).toEqual({ kind: "refused", retry: true });
    },
  );

  it.each(["SMTP_HOST", "SMTP_PASS"])("%s can't be read: certainly not sent, and the reason isn't logged", async (name) => {
    const log = vi.spyOn(console, "error").mockReturnValue();
    h.broken = name;
    const err = await sendEmail({ to: "x@y.test", subject: "s", html: "h" }).catch((e: unknown) => e);
    expect(outcomeOf(err)).toEqual({ kind: "refused", retry: true });
    expect(JSON.stringify(log.mock.calls)).toContain("MailSettingsError");
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret-value");
  });
});

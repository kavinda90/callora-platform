/**
 * The mail server for Callora's own emails, test sends and automations. Its
 * settings are read for each email, so a change on the admin page counts within a
 * minute; without one there, the environment's apply (CAL-074).
 */
import nodemailer, { type Transporter } from "nodemailer";
import { getServiceSecret, type AllowedSecret } from "../config.js";

/** The settings can't be read or can't be right, so nothing was sent. `outcomeOf` knows the name. */
export class MailSettingsError extends Error {
  constructor() {
    super("The mail settings can't be used");
    this.name = "MailSettingsError";
  }
}

async function setting(name: AllowedSecret): Promise<string> {
  try {
    return (await getServiceSecret(name)).trim();
  } catch (err) {
    if ((err as Error | null)?.name === "SecretNotFoundError") return "";
    throw new MailSettingsError();
  }
}

/** Null when no mail server is set. */
export async function mailServer(): Promise<{ transporter: Transporter; from: string } | null> {
  const host = await setting("SMTP_HOST");
  if (!host) return null;
  const [portText, user, pass, sender] = await Promise.all([
    setting("SMTP_PORT"),
    setting("SMTP_USER"),
    setting("SMTP_PASS"),
    setting("SMTP_FROM"),
  ]);
  const port = Number(portText || 587);
  const from = sender || process.env.EMAIL_FROM || "Callora <noreply@callora.ai>";
  // Found out here, before a connection: a later error could mean that the email went out.
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || !/[^\s<>@]+@[^\s<>@]+/.test(from)) throw new MailSettingsError();
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: user && pass ? { user, pass } : undefined,
    // Nodemailer waits up to ten minutes by default (CAL-158).
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 15_000,
  });
  return { transporter, from };
}

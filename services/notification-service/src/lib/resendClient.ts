/**
 * Resend HTTP API wrapper used by the cold-email pipeline.
 *
 * - Reads `RESEND_API_KEY` lazily via `getServiceSecret` (per-call, never
 *   cached in module scope) so AWS Secrets Manager rotation is honored.
 * - Wraps the two Resend endpoints we actually need for Wave A:
 *     POST /domains
 *     GET  /domains
 *     GET  /domains/:id
 *     POST /domains/:id/verify
 *     DELETE /domains/:id
 *     POST /emails
 *     POST /emails/batch
 *     GET  /emails/receiving/:id
 * - Returns plain JSON; consumers decide how to map errors (route-level
 *   try/catch is fine — we deliberately surface the upstream message).
 *
 * NOTE: This is the ONLY module in notification-service permitted to talk to
 * the Resend REST API. Other modules go through `sendColdEmail` /
 * `provisionDomain` etc. exported below.
 */

import { giveUp } from "@callora/shared";
import { getServiceSecret } from "../config.js";
import { holdRequests, takeTurn } from "./resendRate.js";

const RESEND_BASE = "https://api.resend.com";
/** Together they must stay below the claim expiry of workers/emailSweep.ts. */
const TIMEOUT_MS = 30_000;
const MAX_WAIT_MS = 15_000;
/** Of one email request that Resend refuses because there were too many. */
const MAX_TRIES = 3;

/** The request certainly never reached Resend. */
class ResendNotSentError extends Error {
  /** `busy`: only because too many requests were waiting. */
  constructor(readonly busy = false) {
    super("Resend was not asked");
    this.name = "ResendNotSentError";
  }
}

/** The answer is larger than this request may read. */
class ResendTooLargeError extends Error {
  constructor() {
    super("Resend's answer is too large");
    this.name = "ResendTooLargeError";
  }
}

async function readText(res: Response, maxBytes: number | undefined): Promise<string> {
  if (!maxBytes || !res.body) return res.text();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new ResendTooLargeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const NEVER_CONNECTED = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"];
interface Cause {
  code?: string;
  syscall?: string;
  errors?: Cause[];
}

/** Connection refused, DNS failure or connect timeout. */
function neverConnected(cause: Cause | undefined): boolean {
  if (!cause) return false;
  // Several addresses tried: every one must have failed while connecting.
  if (cause.errors?.length) return cause.errors.every((e) => e.syscall === "connect" || neverConnected(e));
  return (
    NEVER_CONNECTED.includes(cause.code ?? "") || (cause.code === "ETIMEDOUT" && cause.syscall === "connect")
  );
}

// The frontend gives up after 15 seconds, and one verify press makes three
// domain requests. Other requests get TIMEOUT_MS.
const DOMAIN_TIMEOUT_MS = 4_000;

class ResendError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown) {
    super(
      typeof body === "object" && body && "message" in body
        ? String((body as { message: unknown }).message)
        : `Resend HTTP ${status}`,
    );
    this.name = "ResendError";
    this.status = status;
    this.body = body;
  }
}

/** More requests than Resend takes in a second. Refused as a whole, so it can be repeated. */
function tooMany(err: unknown): boolean {
  const e = err as { name?: unknown; status?: unknown; body?: { name?: unknown } | null } | null;
  return e?.name === "ResendError" && e.status === 429 && e.body?.name === "rate_limit_exceeded";
}

/** Not sent only because the limit all customers share was reached. */
export function isResendBusy(err: unknown): boolean {
  const e = err as { name?: unknown; busy?: unknown } | null;
  return tooMany(err) || (e?.name === "ResendNotSentError" && e.busy === true);
}

/** An email request, at its turn. */
async function sendInTurn<T>(path: string, body: unknown): Promise<T> {
  const deadline = performance.now() + MAX_WAIT_MS;
  for (let tries = 1; ; tries++) {
    if (!(await takeTurn(deadline, giveUp))) throw new ResendNotSentError(true);
    try {
      return await resendFetch<T>(path, { method: "POST", body });
    } catch (err) {
      if (!tooMany(err) || tries >= MAX_TRIES) throw err;
    }
  }
}

async function resendFetch<T>(
  path: string,
  init: { method: "GET" | "POST" | "DELETE"; body?: unknown; timeoutMs?: number; maxBytes?: number; holdsAll?: boolean } = { method: "GET" },
): Promise<T> {
  let apiKey: string;
  try {
    apiKey = (await getServiceSecret("RESEND_API_KEY")).trim();
  } catch {
    throw new ResendNotSentError();
  }
  // `fetch` would quote it in its error, which is stored with the send (CAL-115).
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new ResendNotSentError();

  // Cut after the time limit, or when a shutdown can't wait any longer.
  const cut = new AbortController();
  const abort = () => cut.abort();
  if (giveUp.aborted) abort();
  giveUp.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, init.timeoutMs ?? TIMEOUT_MS);
  try {
    let res: Response;
    try {
      res = await fetch(`${RESEND_BASE}${path}`, {
        method: init.method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: init.body ? JSON.stringify(init.body) : undefined,
        // A redirect could fail to connect after the request was delivered.
        redirect: "manual",
        signal: cut.signal,
      });
    } catch (err) {
      if (neverConnected((err as { cause?: Cause }).cause)) throw new ResendNotSentError();
      throw err;
    }

    let json: unknown = null;
    let text = "";
    try {
      text = await readText(res, init.maxBytes);
    } catch (err) {
      // The status of a refusal is known even if its body is lost.
      if (res.ok) throw err;
    }
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text };
      }
    }

    if (!res.ok) {
      const err = new ResendError(res.status, json);
      if (init.holdsAll !== false && tooMany(err)) holdRequests(res.headers.get("retry-after"));
      throw err;
    }
    return json as T;
  } finally {
    clearTimeout(timer);
    giveUp.removeEventListener("abort", abort);
  }
}

// =====================================================================
// Domains
// =====================================================================

export interface ResendDomainRecord {
  record: string;
  name: string;
  type: string;
  ttl: string | number;
  status?: string;
  value: string;
  priority?: number;
}

export interface ResendDomain {
  id: string;
  name: string;
  status:
    | "not_started"
    | "pending"
    | "verified"
    | "failed"
    | "partially_verified"
    | "partially_failed";
  region?: string;
  records?: ResendDomainRecord[];
  created_at?: string;
}

export function createResendDomain(args: {
  name: string;
  region?: string;
}): Promise<ResendDomain> {
  return resendFetch<ResendDomain>("/domains", {
    method: "POST",
    body: { name: args.name, ...(args.region ? { region: args.region } : {}) },
  });
}

export function getResendDomain(domainId: string): Promise<ResendDomain> {
  return resendFetch<ResendDomain>(`/domains/${domainId}`, {
    method: "GET",
    timeoutMs: DOMAIN_TIMEOUT_MS,
  });
}

/** The reply says nothing about the result: read the domain for that. */
export function verifyResendDomain(domainId: string): Promise<{ id: string }> {
  return resendFetch<{ id: string }>(`/domains/${domainId}/verify`, {
    method: "POST",
    timeoutMs: DOMAIN_TIMEOUT_MS,
  });
}

export function deleteResendDomain(domainId: string): Promise<unknown> {
  return resendFetch(`/domains/${domainId}`, { method: "DELETE", timeoutMs: DOMAIN_TIMEOUT_MS });
}

// =====================================================================
// Emails
// =====================================================================

export interface SendEmailInput {
  from: string;          // "Display Name <user@domain.com>"
  to: string;
  subject: string;
  html: string;
  text?: string;
  reply_to?: string | string[];
  headers?: Record<string, string>;
  // For step 2+ replies: the original Message-ID (RFC 5322) so Gmail threads.
  in_reply_to?: string;
  references?: string;
  tags?: Array<{ name: string; value: string }>;
}

export interface SendEmailResponse {
  id: string;
}

function emailBody(input: SendEmailInput) {
  const headers: Record<string, string> = { ...(input.headers ?? {}) };
  if (input.in_reply_to) headers["In-Reply-To"] = input.in_reply_to;
  if (input.references) headers["References"] = input.references;
  return {
    from: input.from,
    to: input.to,
    subject: input.subject,
    html: input.html,
    ...(input.text ? { text: input.text } : {}),
    ...(input.reply_to ? { reply_to: input.reply_to } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(input.tags?.length ? { tags: input.tags } : {}),
  };
}

export async function sendResendEmail(
  input: SendEmailInput,
): Promise<SendEmailResponse> {
  const sent = await sendInTurn<SendEmailResponse | null>("/emails", emailBody(input));
  // A 2xx without an id can't be told from a send: the status makes it unknown.
  if (typeof sent?.id !== "string" || !sent.id) throw new ResendError(200, null);
  return sent;
}

/**
 * Up to 100 emails in one request, which Resend takes or refuses as a whole.
 * The id of each, in order; null where the answer doesn't say (result unknown).
 */
export async function sendResendBatch(inputs: SendEmailInput[]): Promise<Array<string | null>> {
  const sent = await sendInTurn<{ data?: unknown } | null>("/emails/batch", inputs.map(emailBody));
  // Ids are matched by position, so a list of another length says nothing.
  const data = Array.isArray(sent?.data) && sent.data.length === inputs.length ? sent.data : [];
  return inputs.map((_, i) => {
    const id = (data[i] as { id?: unknown } | undefined)?.id;
    return typeof id === "string" && id ? id : null;
  });
}

// =====================================================================
// Received emails
// =====================================================================

/** Resend's webhook is waiting for us. */
const RECEIVED_TIMEOUT_MS = 8_000;
const RECEIVED_MAX_BYTES = 5 * 1024 * 1024;

export interface ReceivedEmail {
  text: string;
  html: string;
}

/**
 * What a received email says: its webhook event doesn't. Needs an API key with
 * full access. Takes no turn, like the domain requests: lib/receivedEmail.ts keeps
 * them apart, and too many of them don't make everybody's email wait.
 * resend.com/docs/api-reference/emails/retrieve-received-email
 */
export async function getReceivedEmail(emailId: unknown): Promise<ReceivedEmail> {
  if (typeof emailId !== "string" || !/^[\w-]{1,100}$/.test(emailId)) throw new Error("no email id");
  // "cid": without the pictures, which would otherwise be inside the HTML.
  const mail = await resendFetch<Record<string, unknown> | null>(`/emails/receiving/${emailId}?html_format=cid`, {
    method: "GET",
    timeoutMs: RECEIVED_TIMEOUT_MS,
    maxBytes: RECEIVED_MAX_BYTES,
    holdsAll: false,
  });
  // An answer of another kind must not pass for an empty email.
  if (!mail || !("text" in mail || "html" in mail)) throw new ResendError(200, null);
  const str = (value: unknown) => (typeof value === "string" ? value : "");
  return { text: str(mail.text), html: str(mail.html) };
}

export { ResendError, ResendNotSentError, ResendTooLargeError };

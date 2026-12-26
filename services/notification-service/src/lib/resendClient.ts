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
 *     POST /emails
 * - Returns plain JSON; consumers decide how to map errors (route-level
 *   try/catch is fine — we deliberately surface the upstream message).
 *
 * NOTE: This is the ONLY module in notification-service permitted to talk to
 * the Resend REST API. Other modules go through `sendColdEmail` /
 * `provisionDomain` etc. exported below.
 */

import { getServiceSecret } from "../config.js";

const RESEND_BASE = "https://api.resend.com";

// The frontend gives up after 15 seconds, and one verify press makes three
// domain requests. `/emails` has no limit: a sent email would look unsent.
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

async function resendFetch<T>(
  path: string,
  init: { method: "GET" | "POST" | "DELETE"; body?: unknown; timeoutMs?: number } = { method: "GET" },
): Promise<T> {
  const apiKey = await getServiceSecret("RESEND_API_KEY");
  const res = await fetch(`${RESEND_BASE}${path}`, {
    method: init.method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: init.timeoutMs ? AbortSignal.timeout(init.timeoutMs) : undefined,
  });

  let json: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
  }

  if (!res.ok) throw new ResendError(res.status, json);
  return json as T;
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

export async function sendResendEmail(
  input: SendEmailInput,
): Promise<SendEmailResponse> {
  const headers: Record<string, string> = { ...(input.headers ?? {}) };
  if (input.in_reply_to) headers["In-Reply-To"] = input.in_reply_to;
  if (input.references) headers["References"] = input.references;

  return resendFetch<SendEmailResponse>("/emails", {
    method: "POST",
    body: {
      from: input.from,
      to: input.to,
      subject: input.subject,
      html: input.html,
      ...(input.text ? { text: input.text } : {}),
      ...(input.reply_to ? { reply_to: input.reply_to } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(input.tags?.length ? { tags: input.tags } : {}),
    },
  });
}

export { ResendError };

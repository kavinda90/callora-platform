/**
 * Thin wrapper around the Vapi REST API that:
 *  - lazily resolves the platform Vapi key via getServiceSecret
 *  - guards every call with a circuit breaker
 *  - exposes a small surface (purchaseNumber, releaseNumber, createCall, getCall)
 *
 * Keep this file boring on purpose — the actual Vapi REST shapes can be
 * confirmed/refined later without touching callers.
 */

import axios from "axios";
import { getServiceSecret } from "../config.js";
import { CircuitBreaker, CircuitOpenError } from "../lib/circuitBreaker.js";
import { timeVendorCall, logger, withSpan, giveUp } from "@callora/shared";

const BASE_URL = "https://api.vapi.ai";

const breaker = new CircuitBreaker({
  name: "vapi",
  failureThreshold: 5,
  cooldownMs: 30_000,
});

// Reading a call must never stop calls, and asking for a demo's result must never
// stop the reads that act on an opt-out (CAL-208).
const readBreaker = new CircuitBreaker({ name: "vapi-read", failureThreshold: 5, cooldownMs: 30_000 });
const pollBreaker = new CircuitBreaker({ name: "vapi-poll", failureThreshold: 5, cooldownMs: 30_000 });

// Not kept here: getServiceSecret caches for 60 seconds, so a rotation takes effect (CAL-073).
function getKey(): Promise<string> {
  return getServiceSecret("VAPI_PRIVATE_KEY");
}

function authHeaders(key: string): Record<string, string> {
  return {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
}

function redactErr(err: any): Record<string, unknown> {
  return {
    status: err?.response?.status,
    statusText: err?.response?.statusText,
    code: err?.code,
    message: err?.message,
  };
}

/**
 * What callers get instead of the axios error, which carries the request and so
 * the `Authorization` header with the platform key (CAL-073).
 */
export class VapiError extends Error {
  readonly httpStatus: number | undefined;
  readonly code: string | undefined;
  constructor(err: any) {
    super(typeof err?.message === "string" ? err.message : "Vapi request failed");
    this.name = "VapiError";
    this.httpStatus = err?.response?.status;
    this.code = err?.code;
  }
}

/**
 * What a failed `createCall` means for the person (CAL-081):
 *   unavailable  not sent, and not their fault: call them later
 *   rejected     not sent: Vapi refuses this request
 *   unknown      may have been sent: never repeat it
 */
export type CallOutcome = "unavailable" | "rejected" | "unknown";

export class VapiCallError extends VapiError {
  constructor(
    readonly outcome: CallOutcome,
    err: unknown,
  ) {
    super(err);
  }
}

/** Our key can't be read, so no request can be made at all (CAL-073). */
export class VapiKeyUnavailableError extends VapiCallError {
  constructor() {
    super("unavailable", { message: "The calling provider is not configured" });
  }
}

/** Our account has too many calls at once. Nothing was sent (CAL-090). */
export class VapiBusyError extends VapiCallError {
  constructor() {
    super("unavailable", { message: "Too many calls at once" });
  }
}

/**
 * Each refusal costs a customer a reservation of their spend cap that can't be
 * given back yet (CAL-188), so nobody asks again for 30 seconds, then a minute,
 * up to five.
 */
export const busy = { until: 0, refusals: 0 };
export function setBusy(refused: boolean): void {
  // The answer to a request sent before the last refusal changes nothing.
  if (Date.now() < busy.until) return;
  busy.refusals = refused ? busy.refusals + 1 : 0;
  busy.until = refused ? Date.now() + Math.min(30_000 * 2 ** (busy.refusals - 1), 300_000) : 0;
}

/** People report a 400 for it, and sometimes a 429; Vapi doesn't document it. */
function isBusy(err: unknown): boolean {
  const { status, data } = ((err ?? {}) as NetworkError).response ?? {};
  return status === 429 || (status === 400 && /concurren/i.test(String(data?.message)));
}

/** Errors from before a connection existed, so the request never left. */
const NOT_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
const BEFORE_SENDING = new Set(["connect", "getaddrinfo"]);

interface NetworkError {
  code?: string;
  syscall?: string;
  cause?: NetworkError;
  errors?: NetworkError[];
  response?: { status?: number; data?: { message?: unknown } };
}

function outcomeOf(err: unknown): CallOutcome {
  const error = (err ?? {}) as NetworkError;
  const status = error.response?.status;
  if (status !== undefined) {
    // Our account, not this person.
    if ([401, 402, 403].includes(status)) return "unavailable";
    return [400, 404, 422].includes(status) ? "rejected" : "unknown";
  }
  if (!error.code || !NOT_CONNECTED.has(error.code)) return "unknown";
  // The same code on an open connection would not prove that nothing was sent.
  const cause = error.cause ?? error;
  const attempts = cause.errors ?? [cause]; // one per address tried
  return attempts.every((a) => BEFORE_SENDING.has(a.syscall ?? "")) ? "unavailable" : "unknown";
}

async function requireKey(): Promise<string> {
  const key = await getKey().catch(() => "");
  if (!key) throw new VapiKeyUnavailableError();
  return key;
}

const shuttingDown = () => new VapiCallError("unavailable", { message: "Shutting down" });

/** Throws if a call can't even be tried. Ask before a claim takes a unit (CAL-081). */
export async function assertVapiReady(): Promise<void> {
  await requireKey();
  if (breaker.isOpen) throw new VapiCallError("unavailable", new CircuitOpenError("vapi"));
  if (Date.now() < busy.until) throw new VapiBusyError();
  if (giveUp.aborted) throw shuttingDown();
}

export interface PurchasedNumber {
  id: string;
  number: string; // E.164
}

export interface PurchaseOptions {
  orgName: string;
  areaCode?: string;
  provider?: "vapi" | "twilio";
}

/**
 * Buy a Vapi-managed phone number. Idempotency is the caller's
 * responsibility — this function always issues a purchase.
 */
export async function purchaseNumber(opts: PurchaseOptions): Promise<PurchasedNumber> {
  const key = await getKey();
  return breaker.exec(() => timeVendorCall("vapi", "purchaseNumber", async () => {
    try {
      const res = await axios.post(
        `${BASE_URL}/phone-number`,
        {
          provider: opts.provider ?? "vapi",
          numberDesiredAreaCode: opts.areaCode ?? "415",
          name: `Callora - ${opts.orgName.slice(0, 40)}`,
        },
        { headers: authHeaders(key), timeout: 30_000 }
      );
      const { id, number } = res.data as { id: string; number: string };
      if (!id || !number) {
        throw new Error(`vapi returned unexpected shape: ${JSON.stringify(res.data)}`);
      }
      return { id, number };
    } catch (err: any) {
      logger.error({ err: redactErr(err) }, "[vapi.purchaseNumber] failed");
      throw new VapiError(err);
    }
  }));
}

/**
 * Release a Vapi-managed phone number. Treats 404 as success (already gone).
 */
export async function releaseNumber(phoneNumberId: string): Promise<void> {
  const key = await getKey();
  return breaker.exec(() => timeVendorCall("vapi", "releaseNumber", async () => {
    try {
      await axios.delete(`${BASE_URL}/phone-number/${phoneNumberId}`, {
        headers: authHeaders(key),
        timeout: 30_000,
      });
    } catch (err: any) {
      if (err?.response?.status === 404) return;
      logger.error({ err: redactErr(err) }, "[vapi.releaseNumber] failed");
      throw new VapiError(err);
    }
  }));
}

export interface CreateCallInput {
  phoneNumberId: string;
  toNumber: string; // E.164
  customerName: string;
  firstMessage: string;
  systemPrompt: string;
  // Wave F2 — server-tool definitions injected into the assistant config
  // so the LLM can invoke them mid-call. Vapi POSTs each invocation to the
  // configured server URL (set on the Vapi account, not per call).
  tools?: ReadonlyArray<unknown>;
  /** Our attempt id (40 characters at most). Webhooks carry it back as `call.name`. */
  name?: string;
}

/**
 * What Vapi sends our webhook. This replaces Vapi's own list, which has no
 * transcripts: without them no spoken opt-out arrives during a call (CAL-096).
 */
const SERVER_MESSAGES = ['transcript[transcriptType="final"]', "tool-calls", "status-update", "end-of-call-report"];

const BUSY = Symbol("busy");

/** Throws `VapiCallError`, whose `outcome` says whether the person may be tried again. */
export async function createCall(input: CreateCallInput): Promise<{ id: string }> {
  const key = await requireKey();
  if (giveUp.aborted) throw shuttingDown();
  let id: unknown;
  try {
    id = await breaker.exec(() => timeVendorCall("vapi", "createCall", () => withSpan(
      "vapi.createCall",
      { "vapi.phoneNumberId": input.phoneNumberId },
      async () => {
        try {
          const res = await axios.post(
            `${BASE_URL}/call`,
            {
              name: input.name,
              phoneNumberId: input.phoneNumberId,
              customer: { number: input.toNumber, name: input.customerName },
              assistant: {
                firstMessage: input.firstMessage,
                serverMessages: SERVER_MESSAGES,
                model: {
                  provider: "openai",
                  model: "gpt-4o-mini",
                  messages: [{ role: "system", content: input.systemPrompt }],
                  ...(input.tools && input.tools.length
                    ? { tools: input.tools }
                    : {}),
                },
              },
            },
            // A redirect would hide whether the first request was accepted.
            { headers: authHeaders(key), timeout: 30_000, maxRedirects: 0, signal: giveUp }
          );
          return res.data?.id;
        } catch (err: unknown) {
          logger.error({ err: redactErr(err) }, "[vapi.createCall] failed");
          // Vapi works, so this must not open the breaker that all calls share.
          if (isBusy(err)) return BUSY;
          throw new VapiCallError(outcomeOf(err), err);
        }
      }
    )));
  } catch (err: unknown) {
    if (err instanceof VapiCallError) throw err;
    throw new VapiCallError(err instanceof CircuitOpenError ? "unavailable" : "unknown", err);
  }
  setBusy(id === BUSY);
  if (id === BUSY) throw new VapiBusyError();
  if (typeof id !== "string" || !id) throw new VapiCallError("unknown", { message: "Vapi returned no call id" });
  return { id };
}

/** Vapi's answers to a read that are about this call, not about Vapi. */
const ABOUT_THIS_CALL = [400, 404, 410, 422];
const httpStatusOf = (err: unknown): number | undefined => (err instanceof VapiError ? err.httpStatus : undefined);
export const isAboutThisCall = (err: unknown): boolean => ABOUT_THIS_CALL.includes(httpStatusOf(err) ?? 0);
/** Vapi doesn't have the call. A 400 or 422 doesn't say that. */
export const isNoSuchCall = (err: unknown): boolean => [404, 410].includes(httpStatusOf(err) ?? 0);

export async function getCall(callId: string, { poll = false } = {}): Promise<any> {
  const key = await getKey();
  const answer = await (poll ? pollBreaker : readBreaker).exec(() => timeVendorCall("vapi", "getCall", async () => {
    try {
      const res = await axios.get(`${BASE_URL}/call/${callId}`, {
        headers: authHeaders(key),
        timeout: 15_000,
      });
      return res.data;
    } catch (err: any) {
      logger.error({ err: redactErr(err) }, "[vapi.getCall] failed");
      const failure = new VapiError(err);
      // Vapi works, so a call it doesn't have must not open the breaker.
      if (isAboutThisCall(failure)) return failure;
      throw failure;
    }
  }));
  if (answer instanceof VapiError) throw answer;
  return answer;
}

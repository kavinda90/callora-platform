/**
 * Thin wrapper around the Vapi REST API that:
 *  - lazily resolves the platform Vapi key via getServiceSecret
 *  - guards every call with a circuit breaker
 *  - exposes a small surface (findNumber, importNumber, releaseNumber, createCall, getCall)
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

// A number that can't be set up must never stop calls either (CAL-228).
const numberBreaker = new CircuitBreaker({ name: "vapi-numbers", failureThreshold: 5, cooldownMs: 30_000 });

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
 * Asking again at once would only be refused again, so nobody does for 30 seconds,
 * then a minute, up to five.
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

export interface VapiNumber {
  id: string;
  number: string; // E.164
}

/** A request about our numbers. Errors never hold the key, nor Twilio's. */
async function numberRequest<T>(what: string, run: (headers: Record<string, string>) => Promise<{ data: T }>): Promise<T> {
  const key = await getKey();
  return numberBreaker.exec(() => timeVendorCall("vapi", what, async () => {
    try {
      return (await run(authHeaders(key))).data;
    } catch (err: unknown) {
      logger.error({ err: redactErr(err) }, `[vapi.${what}] failed`);
      throw new VapiError(err);
    }
  }));
}

/** The number in Vapi with these digits, or null. */
export async function findNumber(e164: string): Promise<VapiNumber | null> {
  const list = await numberRequest<{ id: string; number?: string }[]>("findNumber", (headers) =>
    axios.get(`${BASE_URL}/phone-number`, { headers, params: { limit: 1000 }, timeout: 15_000, maxRedirects: 0 })
  );
  // Not "none": then the number would be imported twice.
  if (!Array.isArray(list)) throw new VapiError({ message: "Vapi answered without a list" });
  const found = list.find((n) => n.number === e164);
  return found ? { id: found.id, number: e164 } : null;
}

/** Lets Vapi call from a number of our Twilio account (CAL-228). */
export async function importNumber(opts: {
  e164: string;
  name: string;
  twilio: { accountSid: string; apiKey: string; apiSecret: string };
}): Promise<VapiNumber> {
  const data = await numberRequest<{ id?: string }>("importNumber", (headers) =>
    axios.post(
      `${BASE_URL}/phone-number`,
      {
        provider: "twilio",
        number: opts.e164,
        twilioAccountSid: opts.twilio.accountSid,
        twilioApiKey: opts.twilio.apiKey,
        twilioApiSecret: opts.twilio.apiSecret,
        // Callora sends no text messages.
        smsEnabled: false,
        name: opts.name.slice(0, 40),
      },
      { headers, timeout: 20_000, maxRedirects: 0 }
    )
  );
  if (!data?.id) throw new VapiError({ message: "Vapi returned a number without its id" });
  return { id: data.id, number: opts.e164 };
}

/** Removes a number from Vapi; Twilio keeps it. One that is already gone counts as done. */
export async function releaseNumber(phoneNumberId: string): Promise<void> {
  try {
    await numberRequest("releaseNumber", (headers) =>
      axios.delete(`${BASE_URL}/phone-number/${encodeURIComponent(phoneNumberId)}`, { headers, timeout: 15_000 })
    );
  } catch (err: unknown) {
    if (err instanceof VapiError && err.httpStatus === 404) return;
    throw err;
  }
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
  /** Vapi ends the call after this. */
  maxDurationSeconds: number;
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
                maxDurationSeconds: input.maxDurationSeconds,
                // Vapi records every call unless told not to, and nobody on the call is told (CAL-283).
                // A packet capture can hold the sound as well.
                artifactPlan: { recordingEnabled: false, pcapEnabled: false },
                // Nobody listens in. Control stays: a spoken opt-out ends the call through it.
                monitorPlan: { listenEnabled: false, controlEnabled: true },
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
          const failure = new VapiCallError(outcomeOf(err), err);
          // The same for a call it won't make: other customers' calls must go on (CAL-307).
          if (failure.outcome === "rejected") return failure;
          throw failure;
        }
      }
    )));
  } catch (err: unknown) {
    if (err instanceof VapiCallError) throw err;
    throw new VapiCallError(err instanceof CircuitOpenError ? "unavailable" : "unknown", err);
  }
  if (id instanceof VapiCallError) throw id;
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

/** Deletes a call and all that Vapi keeps of it. "unknown": Vapi has no such call. */
export async function deleteCall(callId: string): Promise<"deleted" | "unknown"> {
  const key = await getKey();
  const answer = await pollBreaker.exec(() => timeVendorCall("vapi", "deleteCall", async () => {
    try {
      const { data } = await axios.delete(`${BASE_URL}/call/${encodeURIComponent(callId)}`, {
        headers: authHeaders(key),
        timeout: 15_000,
        maxRedirects: 0,
      });
      // About this call only: the others can still be deleted.
      if (data?.status === "deletion-failed") {
        return new VapiError({ message: "Vapi could not delete the call", response: { status: 422 } });
      }
      return null;
    } catch (err: unknown) {
      const failure = err instanceof VapiError ? err : new VapiError(err);
      if (isAboutThisCall(failure)) return failure;
      logger.error({ err: redactErr(err) }, "[vapi.deleteCall] failed");
      throw failure;
    }
  }));
  if (answer && !isNoSuchCall(answer)) throw answer;
  return answer ? "unknown" : "deleted";
}

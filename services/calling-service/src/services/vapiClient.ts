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
import { CircuitBreaker } from "../lib/circuitBreaker.js";
import { timeVendorCall, logger, withSpan } from "@callora/shared";

const BASE_URL = "https://api.vapi.ai";

const breaker = new CircuitBreaker({
  name: "vapi",
  failureThreshold: 5,
  cooldownMs: 30_000,
});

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
}

export async function createCall(input: CreateCallInput): Promise<{ id: string }> {
  const key = await getKey();
  return breaker.exec(() => timeVendorCall("vapi", "createCall", () => withSpan(
    "vapi.createCall",
    { "vapi.phoneNumberId": input.phoneNumberId, "vapi.toNumber": input.toNumber },
    async () => {
    try {
      const res = await axios.post(
        `${BASE_URL}/call`,
        {
          phoneNumberId: input.phoneNumberId,
          customer: { number: input.toNumber, name: input.customerName },
          assistant: {
            firstMessage: input.firstMessage,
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
        { headers: authHeaders(key), timeout: 30_000 }
      );
      return { id: res.data.id };
    } catch (err: any) {
      logger.error({ err: redactErr(err) }, "[vapi.createCall] failed");
      throw new VapiError(err);
    }
    }
  )));
}

export async function getCall(callId: string): Promise<any> {
  const key = await getKey();
  return breaker.exec(() => timeVendorCall("vapi", "getCall", async () => {
    try {
      const res = await axios.get(`${BASE_URL}/call/${callId}`, {
        headers: authHeaders(key),
        timeout: 15_000,
      });
      return res.data;
    } catch (err: any) {
      logger.error({ err: redactErr(err) }, "[vapi.getCall] failed");
      throw new VapiError(err);
    }
  }));
}

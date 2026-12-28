/**
 * Callora's own Twilio account (CAL-228): Vapi's numbers only receive calls, so numbers
 * for calling are bought here and imported into Vapi. Each number carries our name for
 * it, which is how a purchase is found again after a crash.
 */
import axios, { type AxiosRequestConfig } from "axios";
import { logger, timeVendorCall } from "@callora/shared";
import { getServiceSecret } from "../config.js";
import { CircuitBreaker } from "../lib/circuitBreaker.js";

const BASE_URL = "https://api.twilio.com/2010-04-01/Accounts";
const TIMEOUT_MS = 10_000;
const BUY_TIMEOUT_MS = 20_000;

const breaker = new CircuitBreaker({ name: "twilio", failureThreshold: 5, cooldownMs: 30_000 });

export interface TwilioKeys {
  accountSid: string;
  apiKey: string;
  apiSecret: string;
}

export interface TwilioNumber {
  sid: string;
  e164: string;
  name: string;
}

/** Instead of the axios error, which carries the key. `twilioCode`: see Twilio's error list. */
export class TwilioError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
    readonly twilioCode?: number,
  ) {
    super(message);
    this.name = "TwilioError";
  }
}

async function secret(name: "TWILIO_ACCOUNT_SID" | "TWILIO_API_KEY" | "TWILIO_API_SECRET"): Promise<string> {
  try {
    return (await getServiceSecret(name)).trim();
  } catch (err) {
    // Not set. Anything else means that we don't know.
    if ((err as Error | null)?.name === "SecretNotFoundError") return "";
    throw new TwilioError("The Twilio settings can't be read");
  }
}

/** Null when no Twilio account is set. */
export async function twilioKeys(): Promise<TwilioKeys | null> {
  const [accountSid, apiKey, apiSecret] = await Promise.all([
    secret("TWILIO_ACCOUNT_SID"),
    secret("TWILIO_API_KEY"),
    secret("TWILIO_API_SECRET"),
  ]);
  if (!accountSid && !apiKey && !apiSecret) return null;
  // The SID is part of the address, so it must be one.
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid) || !apiKey || !apiSecret) {
    throw new TwilioError("The Twilio settings are incomplete");
  }
  return { accountSid, apiKey, apiSecret };
}

async function request<T>(keys: TwilioKeys, what: string, path: string, config: AxiosRequestConfig): Promise<T> {
  return breaker.exec(() =>
    timeVendorCall("twilio", what, async () => {
      try {
        const res = await axios.request<T>({
          url: `${BASE_URL}/${keys.accountSid}/${path}`,
          auth: { username: keys.apiKey, password: keys.apiSecret },
          timeout: TIMEOUT_MS,
          maxRedirects: 0,
          ...config,
        });
        return res.data;
      } catch (err) {
        const { response } = (err ?? {}) as { response?: { status?: number; data?: { code?: unknown } } };
        const code = typeof response?.data?.code === "number" ? response.data.code : undefined;
        logger.error({ status: response?.status, twilioCode: code }, `[twilio.${what}] failed`);
        throw new TwilioError(`Twilio ${what} failed`, response?.status, code);
      }
    }),
  );
}

interface Listed {
  next_page_uri?: string | null;
  incoming_phone_numbers?: { sid: string; phone_number: string; friendly_name: string }[];
}

/** All numbers of the account, up to 1000. `complete` is false if there are more. */
export async function listNumbers(keys: TwilioKeys): Promise<{ numbers: TwilioNumber[]; complete: boolean }> {
  const list = await request<Listed>(keys, "listNumbers", "IncomingPhoneNumbers.json", { method: "GET", params: { PageSize: 1000 } });
  if (!Array.isArray(list?.incoming_phone_numbers)) throw new TwilioError("Twilio answered without a list");
  const numbers = list.incoming_phone_numbers.map((n) => ({ sid: n.sid, e164: n.phone_number, name: n.friendly_name }));
  return { numbers, complete: !list.next_page_uri };
}

/** Our numbers with exactly this name, or with these digits. */
export async function findNumbers(keys: TwilioKeys, by: { name: string } | { e164: string }): Promise<TwilioNumber[]> {
  const params = "name" in by ? { FriendlyName: by.name } : { PhoneNumber: by.e164 };
  const list = await request<Listed>(keys, "findNumbers", "IncomingPhoneNumbers.json", {
    method: "GET",
    params: { ...params, PageSize: 50 },
  });
  if (!Array.isArray(list?.incoming_phone_numbers)) throw new TwilioError("Twilio answered without a list");
  return list.incoming_phone_numbers
    .map((n) => ({ sid: n.sid, e164: n.phone_number, name: n.friendly_name }))
    .filter((n) => ("name" in by ? n.name === by.name : n.e164 === by.e164));
}

/** A free local number, in `areaCode` if there is one, otherwise anywhere in the country. */
export async function searchNumber(
  keys: TwilioKeys,
  { country, areaCode }: { country: "US" | "CA"; areaCode: string },
): Promise<string> {
  for (const wanted of [{ AreaCode: areaCode }, {}]) {
    const found = await request<{ available_phone_numbers?: { phone_number: string }[] }>(
      keys,
      "searchNumbers",
      `AvailablePhoneNumbers/${country}/Local.json`,
      { method: "GET", params: { ...wanted, VoiceEnabled: true, ExcludeAllAddressRequired: true, PageSize: 5 } },
    );
    const e164 = found?.available_phone_numbers?.[0]?.phone_number;
    if (e164) return e164;
  }
  throw new TwilioError(`Twilio has no local number in ${country}`);
}

export async function buyNumber(keys: TwilioKeys, { name, e164 }: { name: string; e164: string }): Promise<TwilioNumber> {
  const bought = await request<{ sid?: string; phone_number?: string }>(keys, "buyNumber", "IncomingPhoneNumbers.json", {
    method: "POST",
    data: new URLSearchParams({ PhoneNumber: e164, FriendlyName: name }),
    timeout: BUY_TIMEOUT_MS,
  });
  if (!bought?.sid || !bought.phone_number) throw new TwilioError("Twilio returned a number without its id or digits");
  return { sid: bought.sid, e164: bought.phone_number, name };
}

/** Gives a number back for good. One that is already gone counts as done. */
export async function giveNumberBack(keys: TwilioKeys, sid: string): Promise<void> {
  try {
    await request(keys, "releaseNumber", `IncomingPhoneNumbers/${encodeURIComponent(sid)}.json`, { method: "DELETE" });
  } catch (err) {
    if (err instanceof TwilioError && err.httpStatus === 404) return;
    throw err;
  }
}

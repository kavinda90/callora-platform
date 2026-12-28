/** CAL-228: a Twilio account and Vapi's number list, behind axios. Each request is recorded, without its query. */
import { vi } from "vitest";

export const TWILIO: Record<string, string> = {
  TWILIO_ACCOUNT_SID: `AC${"0".repeat(32)}`,
  TWILIO_API_KEY: "fake-twilio-key",
  TWILIO_API_SECRET: "fake-twilio-secret",
};
const ACCOUNT = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.TWILIO_ACCOUNT_SID}/`;
const VAPI = "https://api.vapi.ai/phone-number";

/** Short names, in the order a purchase makes them. */
export const BUYING = ["twilio list", "twilio search", "twilio buy", "vapi list", "vapi import"];

export function numberVendors(record: (request: string) => void = () => {}) {
  const twilio: { sid: string; phone_number: string; friendly_name: string }[] = [];
  const vapi: { id: string; number: string }[] = [];
  const requests: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const searches: Record<string, unknown>[] = [];
  /** Area codes without a free number. */
  const soldOut = new Set<string>();
  /** The request that fails next, and whether the vendor did it all the same. */
  let failing: { request: string; done: boolean; status?: number } | undefined;
  let next = 1;
  let noList: "twilio" | "vapi" | undefined;
  let late = false;

  async function answer<T>(name: string, run: () => T): Promise<{ data: T }> {
    requests.push(name);
    record(name);
    await new Promise((r) => setImmediate(r));
    const fails = failing?.request === name ? failing : undefined;
    if (fails && !fails.done) {
      failing = undefined;
      throw Object.assign(new Error("failed"), { config: { auth: TWILIO }, response: { status: fails.status ?? 500 } });
    }
    const data = run();
    if (fails) {
      failing = undefined;
      throw Object.assign(new Error("timeout"), { code: "ECONNABORTED" });
    }
    return { data };
  }

  const request = vi.fn(async (c: { method: string; url: string; params?: Record<string, unknown>; data?: URLSearchParams }) => {
    if (!c.url.startsWith(ACCOUNT)) throw new Error(`unexpected request to ${c.url}`);
    const path = c.url.slice(ACCOUNT.length);
    if (path.startsWith("AvailablePhoneNumbers/")) {
      searches.push({ country: path.split("/")[1], ...c.params });
      return answer("twilio search", () => {
        const area = String(c.params?.AreaCode ?? "212");
        return { available_phone_numbers: soldOut.has(area) ? [] : [{ phone_number: `+1${area}555${String(100 + next).padStart(4, "0")}` }] };
      });
    }
    if (c.method === "GET") {
      return answer("twilio list", () => ({
        // All of them, whatever was asked for: the client has to compare them itself.
        incoming_phone_numbers: noList === "twilio" ? undefined : late ? [] : twilio.slice(),
      }));
    }
    if (c.method === "POST") {
      return answer("twilio buy", () => {
        const bought = { sid: `PN${next++}`, phone_number: c.data!.get("PhoneNumber")!, friendly_name: c.data!.get("FriendlyName")! };
        twilio.push(bought);
        return bought;
      });
    }
    return answer("twilio release", () => {
      const at = twilio.findIndex((n) => path === `IncomingPhoneNumbers/${n.sid}.json`);
      if (at < 0) throw Object.assign(new Error("gone"), { response: { status: 404 } });
      twilio.splice(at, 1);
      return "";
    });
  });
  const get = vi.fn(async (url: string) => {
    if (url !== VAPI) throw new Error(`unexpected request to ${url}`);
    return answer("vapi list", () => (noList === "vapi" ? {} : vapi.slice()));
  });
  const post = vi.fn(async (url: string, body: { number: string }) => {
    if (url !== VAPI) throw new Error(`unexpected request to ${url}`);
    return answer("vapi import", () => {
      bodies.push(body);
      const imported = { id: `ph_${next++}`, number: body.number };
      vapi.push(imported);
      return imported;
    });
  });
  const remove = vi.fn(async (url: string) =>
    answer("vapi release", () => {
      const at = vapi.findIndex((n) => url === `${VAPI}/${n.id}`);
      if (at < 0) throw Object.assign(new Error("gone"), { response: { status: 404 } });
      vapi.splice(at, 1);
      return {};
    }),
  );
  return {
    twilio, vapi, requests, bodies, searches, soldOut, axios: { request, get, post, delete: remove },
    /** Twilio's list doesn't show anything yet. */
    lateList: (on: boolean) => void (late = on),
    withoutList: (vendor?: "twilio" | "vapi") => void (noList = vendor),
    fail: (name: string, done = false, status?: number) => void (failing = { request: name, done, status }),
  };
}

/**
 * CAL-228: a number is bought at Twilio, imported into Vapi and saved, once, also when
 * a step fails or two events ask for it. Twilio, Vapi and the database are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  on: { NUMBER_PURCHASES_ENABLED: true },
  secrets: {} as Record<string, string>,
  axios: {} as Record<string, unknown>,
  logs: [] as unknown[],
  unreadable: "",
  locks: new Set<string>(),
}));

vi.mock("../lib/numberPurchases.js", () => h.on);
vi.mock("axios", () => ({ default: h.axios }));
vi.mock("../config.js", () => ({
  getServiceSecret: async (name: string) => {
    if (name === h.unreadable) throw new Error("database down");
    if (name in h.secrets) return h.secrets[name];
    throw Object.assign(new Error(name), { name: "SecretNotFoundError" });
  },
}));
vi.mock("@callora/shared", async () => {
  const { fakeOrgDb } = await vi.importActual<any>("../../../../tests/_helpers/fake-org-db");
  const db = fakeOrgDb();
  const log = (...args: unknown[]) => void h.logs.push(args);
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    // The advisory lock: held until its transaction ends.
    prisma: new Proxy(db, {
      get: (target, prop) => {
        if (prop !== "$transaction") return target[prop as string];
        return async (run: (tx: unknown) => Promise<unknown>) => {
          const held: string[] = [];
          const tx = new Proxy(target, {
            get: (t, p) =>
              p === "$queryRaw"
                ? async (_sql: unknown, key: string) => {
                    if (h.locks.has(key)) return [{ locked: false }];
                    h.locks.add(key);
                    held.push(key);
                    return [{ locked: true }];
                  }
                : t[p as string],
          });
          try {
            return await run(tx);
          } finally {
            held.forEach((k) => h.locks.delete(k));
          }
        };
      },
    }),
    isOrgBlocked: async () => false,
    logger: { info: log, warn: log, error: log },
    timeVendorCall: (_v: string, _o: string, run: () => unknown) => run(),
    setCircuitBreakerState: () => undefined,
  };
});

import { prisma } from "@callora/shared";
import { addPoolNumber, pickPoolNumber, provisionDedicated, releaseForOrg, rotatePoolNumber } from "../services/numberProvisioner.js";
import { BUYING, TWILIO, numberVendors } from "./helpers/numberVendors";

const db = prisma as any;
let v: ReturnType<typeof numberVendors>;
const own = () => db.rows("orgVapiNumber")[0];
const org = () => db.row("organization", "org_1");

beforeEach(() => {
  db.reset();
  h.on.NUMBER_PURCHASES_ENABLED = true;
  h.secrets = { VAPI_PRIVATE_KEY: "fake-vapi-key", ...TWILIO };
  h.logs.length = 0;
  h.unreadable = "";
  v = numberVendors();
  Object.assign(h.axios, v.axios);
  db.seed("organization", { id: "org_1", name: "Acme", status: "ACTIVE", gdprDeletedAt: null, vapiPhoneNumberId: null, vapiPhoneNumber: null });
});
afterEach(() => expect(h.locks.size).toBe(0));

describe("buying", () => {
  it("buys at Twilio, imports into Vapi and saves both", async () => {
    const got = await provisionDedicated("org_1", "415");
    expect(v.requests).toEqual(BUYING);
    expect(got).toEqual({ vapiPhoneNumberId: v.vapi[0].id, e164: v.twilio[0].phone_number, alreadyProvisioned: false });
    expect(v.twilio[0].friendly_name).toBe("callora:org_1");
    expect(own()).toMatchObject({ provider: "twilio", status: "ACTIVE", areaCode: "415", vapiPhoneNumberId: got.vapiPhoneNumberId });
    expect(org()).toMatchObject({ vapiPhoneNumberId: got.vapiPhoneNumberId, vapiPhoneNumber: got.e164 });
    expect(v.bodies[0]).toMatchObject({ provider: "twilio", number: got.e164, smsEnabled: false });
    expect(v.searches[0]).toMatchObject({ country: "US", AreaCode: "415", VoiceEnabled: true, ExcludeAllAddressRequired: true });
    expect(db.rows("auditLog").map((r: any) => r.action)).toEqual(["number.bought"]);
  });

  it("a second request changes nothing", async () => {
    await provisionDedicated("org_1", "415");
    v.requests.length = 0;
    await expect(provisionDedicated("org_1")).resolves.toMatchObject({ alreadyProvisioned: true });
    expect(v.requests).toEqual([]);
  });

  it("three requests at once buy one number", async () => {
    const all = await Promise.allSettled([1, 2, 3].map(() => provisionDedicated("org_1", "415")));
    expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await provisionDedicated("org_1", "415");
    expect([v.twilio.length, v.vapi.length]).toEqual([1, 1]);
  });

  it.each(BUYING.flatMap((step) => [[step, false], [step, true]] as const))(
    "%s fails (done all the same: %s): the next try ends with one number",
    async (step, done) => {
      v.fail(step, done);
      await expect(provisionDedicated("org_1", "415")).rejects.toThrow();
      expect(db.rows("orgVapiNumber")).toEqual([]);
      await provisionDedicated("org_1", "415");
      expect([v.twilio.length, v.vapi.length]).toEqual([1, 1]);
      expect(own().e164).toBe(v.twilio[0].phone_number);
    },
  );

  it("saving fails: the next try saves the same number", async () => {
    db.failOnce("orgVapiNumber", "upsert");
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow();
    await provisionDedicated("org_1", "415");
    expect([v.twilio.length, v.vapi.length]).toEqual([1, 1]);
    expect(own().vapiPhoneNumberId).toBe(v.vapi[0].id);
  });

  it.each([
    ["416", "CA", "416"],
    ["911", "US", "415"], // no such area
    ["876", "US", "415"], // Jamaica
  ])("area code %s: searched in %s with %s", async (wanted, country, areaCode) => {
    await provisionDedicated("org_1", wanted);
    expect(v.searches[0]).toMatchObject({ country, AreaCode: areaCode });
  });

  it("no number in the area: one from elsewhere in the country", async () => {
    v.soldOut.add("415");
    await provisionDedicated("org_1", "415");
    expect(own().areaCode).toBe("212");
  });

  it("none in the country: nothing is bought", async () => {
    v.soldOut.add("415").add("212");
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow("no local number");
    expect(v.twilio).toEqual([]);
  });

  it.each([
    ["no account", {}],
    ["one part missing", { ...TWILIO, TWILIO_API_SECRET: "" }],
    ["an account id that isn't one", { ...TWILIO, TWILIO_ACCOUNT_SID: "../x" }],
  ])("%s: asks nobody", async (_name, secrets) => {
    h.secrets = { VAPI_PRIVATE_KEY: "fake-vapi-key", ...secrets };
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow(/Twilio/);
    expect(v.requests).toEqual([]);
  });

  it("an answer without a list isn't taken for none", async () => {
    v.withoutList("twilio");
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow("Twilio answered without a list");
    expect(v.twilio).toEqual([]);
    v.withoutList("vapi");
    const error = await provisionDedicated("org_1", "415").catch((e: unknown) => e);
    expect(String(error)).toContain("Vapi answered without a list");
    expect(v.vapi).toEqual([]);
  });

  it("Twilio settings that can't be read aren't taken for none", async () => {
    h.unreadable = "TWILIO_API_KEY";
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow("can't be read");
    await expect(releaseForOrg("org_1")).rejects.toThrow("can't be read");
    expect(v.requests).toEqual([]);
  });

  it("no Vapi key: nothing is bought", async () => {
    h.secrets = TWILIO;
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow();
    expect(v.requests).toEqual([]);
  });

  it("an error holds no key", async () => {
    v.fail("twilio buy");
    const error = await provisionDedicated("org_1", "415").catch((e: unknown) => e);
    expect(JSON.stringify([error, String(error), h.logs])).not.toContain("fake-twilio");
  });
});

describe("while buying is off", () => {
  beforeEach(() => void (h.on.NUMBER_PURCHASES_ENABLED = false));

  it("is how the code ships", async () => {
    const real = await vi.importActual<typeof import("../lib/numberPurchases")>("../lib/numberPurchases");
    expect(real.NUMBER_PURCHASES_ENABLED).toBe(false);
  });

  it("no path asks a vendor or gives a number back", async () => {
    db.seed("orgVapiNumber", { id: "p1", organizationId: "pool", status: "POOL", provider: "vapi", vapiPhoneNumberId: "old", e164: "+14155550100", areaCode: "415", provisionedAt: new Date(0), lastRotatedAt: null });
    for (const run of [() => provisionDedicated("org_1", "415"), () => addPoolNumber("415"), () => rotatePoolNumber("p1")]) {
      await expect(run()).rejects.toThrow("can't be bought yet");
    }
    expect(v.requests).toEqual([]);
  });

  it("a number can still be released", async () => {
    h.on.NUMBER_PURCHASES_ENABLED = true;
    await provisionDedicated("org_1", "415");
    h.on.NUMBER_PURCHASES_ENABLED = false;
    await expect(releaseForOrg("org_1")).resolves.toEqual({ released: true });
    expect([v.twilio, v.vapi]).toEqual([[], []]);
  });
});

describe("releasing", () => {
  it("gives it back at both and clears the organisation", async () => {
    await provisionDedicated("org_1", "415");
    await expect(releaseForOrg("org_1")).resolves.toEqual({ released: true });
    expect([v.twilio, v.vapi]).toEqual([[], []]);
    expect(own().status).toBe("RELEASED");
    expect(org()).toMatchObject({ vapiPhoneNumberId: null, vapiPhoneNumber: null });
    await expect(releaseForOrg("org_1")).resolves.toEqual({ released: false });
  });

  it.each(["vapi release", "twilio list", "twilio release"])("%s fails: still ours, and the next try finishes", async (step) => {
    await provisionDedicated("org_1", "415");
    v.fail(step);
    await expect(releaseForOrg("org_1")).rejects.toThrow();
    expect(own().status).toBe("ACTIVE");
    await releaseForOrg("org_1");
    expect([v.twilio, v.vapi]).toEqual([[], []]);
  });

  it("one that was bought but never saved is given back too", async () => {
    v.fail("vapi import", true);
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow();
    await releaseForOrg("org_1");
    expect([v.twilio, v.vapi]).toEqual([[], []]);
  });

  it("another customer's number stays", async () => {
    v.twilio.push({ sid: "PNother", phone_number: "+14155550177", friendly_name: "callora:org_10" });
    await provisionDedicated("org_1", "415");
    await releaseForOrg("org_1");
    expect(v.twilio.map((n) => n.sid)).toEqual(["PNother"]);
  });

  it("renamed at Twilio: not reported as released", async () => {
    await provisionDedicated("org_1", "415");
    v.twilio[0].friendly_name = "something else";
    await expect(releaseForOrg("org_1")).rejects.toThrow("another name");
    expect(own().status).toBe("ACTIVE");
  });

  it.each<Record<string, string>>([{}, { TWILIO_API_KEY: "half" }])("an old number of Vapi's needs no Twilio account: %o", async (twilio) => {
    h.secrets = { VAPI_PRIVATE_KEY: "fake-vapi-key", ...twilio };
    db.seed("orgVapiNumber", { id: "n1", organizationId: "org_1", status: "ACTIVE", provider: "vapi", vapiPhoneNumberId: "ph_x", e164: "+14155550100" });
    await expect(releaseForOrg("org_1")).resolves.toEqual({ released: true });
    expect(v.requests).toEqual(["vapi release"]);
  });
});

describe("the pool", () => {
  it("a number is added, and replaced once although each step fails first", async () => {
    await addPoolNumber("415");
    const { id, e164 } = own();
    for (const step of [...BUYING, "vapi release", "twilio release"]) {
      v.fail(step, true);
      await expect(rotatePoolNumber(id)).rejects.toThrow();
    }
    await rotatePoolNumber(id);
    expect([v.twilio.length, v.vapi.length]).toEqual([1, 1]);
    expect(own().e164).not.toBe(e164);
    expect(own()).toMatchObject({ status: "POOL", e164: v.twilio[0].phone_number, vapiPhoneNumberId: v.vapi[0].id });
  });

  it("a replaced number that a customer has got since stays", async () => {
    await addPoolNumber("415");
    v.twilio[0].friendly_name = "callora:org_2";
    await rotatePoolNumber(own().id);
    expect(v.twilio.map((n) => n.friendly_name)).toContain("callora:org_2");
  });

  it("prefers the area code, then any", async () => {
    const row = { status: "POOL", spamScore: 0, provisionedAt: new Date(0), lastRotatedAt: null };
    db.seed("orgVapiNumber", { ...row, id: "a", organizationId: "a", areaCode: "212", vapiPhoneNumberId: "ph_212", e164: "+12125550100" });
    db.seed("orgVapiNumber", { ...row, id: "b", organizationId: "b", areaCode: "415", vapiPhoneNumberId: "ph_415", e164: "+14155550100" });
    await expect(pickPoolNumber("415")).resolves.toMatchObject({ vapiPhoneNumberId: "ph_415" });
    await expect(pickPoolNumber("999")).resolves.not.toBeNull();
  });
});

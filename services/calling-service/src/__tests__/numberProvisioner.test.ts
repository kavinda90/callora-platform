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
  limits: [] as number[],
  blocked: false,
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
        return async (run: (tx: unknown) => Promise<unknown>, opts?: { timeout?: number }) => {
          // Only the lock's transaction has a time limit; the others save, and undo it if they fail.
          if (!opts?.timeout) return target.$transaction(run);
          h.limits.push(opts.timeout);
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
    isOrgBlocked: async (id: string) => h.blocked || Boolean(db.row("organization", id)?.gdprDeletedAt),
    findBlockedOrgs: async (ids: string[]) => new Set(ids.filter((id) => h.blocked || db.row("organization", id)?.gdprDeletedAt)),
    logger: { info: log, warn: log, error: log },
    timeVendorCall: (_v: string, _o: string, run: () => unknown) => run(),
    setCircuitBreakerState: () => undefined,
  };
});

import { prisma } from "@callora/shared";
import { LOCK_MS, addPoolNumber, findLeftNumbers, pickPoolNumber, provisionDedicated, releaseForOrg, reportUnknownNumbers, rotatePoolNumber, setupStopped } from "../services/numberProvisioner.js";
import { BUYING, TWILIO, numberVendors } from "./helpers/numberVendors";

const db = prisma as any;
let v: ReturnType<typeof numberVendors>;
const own = () => db.rows("orgVapiNumber")[0];
const org = () => db.row("organization", "org_1");
const leave = () => db.organization.update({ where: { id: "org_1" }, data: { gdprDeletedAt: new Date() } });
const purchases = () => db.rows("numberPurchase");
/** As if every purchase had been started this long ago. */
const age = (minutes: number) => db.numberPurchase.updateMany({ where: {}, data: { startedAt: new Date(Date.now() - minutes * 60_000) } });

beforeEach(() => {
  db.reset();
  h.on.NUMBER_PURCHASES_ENABLED = true;
  h.secrets = { VAPI_PRIVATE_KEY: "fake-vapi-key", ...TWILIO };
  h.logs.length = 0;
  h.unreadable = "";
  h.blocked = false;
  h.limits.length = 0;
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
      await age(11);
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
    await leave();
    db.seed("numberPurchase", { id: "np", name: "callora:org_1", givenBackAt: null });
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
    await leave();
    await expect(releaseForOrg("org_1")).resolves.toEqual({ released: true });
    expect([v.twilio, v.vapi]).toEqual([[], []]);
  });
});

describe("releasing", () => {
  it("gives it back at both and clears the organisation", async () => {
    await provisionDedicated("org_1", "415");
    await leave();
    await expect(releaseForOrg("org_1")).resolves.toEqual({ released: true });
    expect([v.twilio, v.vapi]).toEqual([[], []]);
    expect(own().status).toBe("RELEASED");
    expect(org()).toMatchObject({ vapiPhoneNumberId: null, vapiPhoneNumber: null });
    await expect(releaseForOrg("org_1")).resolves.toEqual({ released: false });
  });

  it.each(["vapi release", "twilio list", "twilio release"])("%s fails: the next try finishes", async (step) => {
    await provisionDedicated("org_1", "415");
    await leave();
    v.fail(step);
    await expect(releaseForOrg("org_1")).rejects.toThrow();
    expect(org().vapiPhoneNumberId).toBeNull();
    await age(120);
    await expect(findLeftNumbers()).resolves.toEqual(["org_1"]);
    await releaseForOrg("org_1");
    expect([v.twilio, v.vapi]).toEqual([[], []]);
  });

  it.each(["vapi release", "twilio list", "twilio release"].flatMap((s) => [[s, false], [s, true]] as const))(
    "%s fails (done all the same: %s) and the customer comes back: one working number",
    async (step, done) => {
      await provisionDedicated("org_1", "415");
      await leave();
      v.fail(step, done);
      await expect(releaseForOrg("org_1")).rejects.toThrow();
      await db.organization.update({ where: { id: "org_1" }, data: { gdprDeletedAt: null } });
      await expect(releaseForOrg("org_1")).resolves.toEqual({ released: false });
      await age(11);
      await provisionDedicated("org_1", "415");
      expect([v.twilio.length, v.vapi.length]).toEqual([1, 1]);
      expect(own()).toMatchObject({ status: "ACTIVE", e164: v.twilio[0].phone_number, vapiPhoneNumberId: v.vapi[0].id });
    },
  );

  it("an old number of Vapi's: a failed release is finished by the next try", async () => {
    await leave();
    v.vapi.push({ id: "ph_x", number: "+14155550100" });
    db.seed("orgVapiNumber", { id: "n1", organizationId: "org_1", status: "ACTIVE", provider: "vapi", vapiPhoneNumberId: "ph_x", e164: "+14155550100" });
    v.fail("vapi release");
    await expect(releaseForOrg("org_1")).rejects.toThrow();
    await releaseForOrg("org_1");
    expect(v.vapi).toEqual([]);
  });

  it("one that was bought but never saved is given back too", async () => {
    v.fail("vapi import", true);
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow();
    await leave();
    await releaseForOrg("org_1");
    expect([v.twilio, v.vapi]).toEqual([[], []]);
  });

  it("another customer's number stays", async () => {
    v.twilio.push({ sid: "PNother", phone_number: "+14155550177", friendly_name: "callora:org_10" });
    await provisionDedicated("org_1", "415");
    await leave();
    await releaseForOrg("org_1");
    expect(v.twilio.map((n) => n.sid)).toEqual(["PNother"]);
  });

  it("renamed by hand at Twilio: given back all the same", async () => {
    await provisionDedicated("org_1", "415");
    await age(60);
    v.twilio[0].friendly_name = "something else";
    await leave();
    await releaseForOrg("org_1");
    expect([v.twilio, v.vapi]).toEqual([[], []]);
  });

  it("given to another customer by hand: stays at both, and is reported", async () => {
    await provisionDedicated("org_1", "415");
    v.twilio[0].friendly_name = "callora:org_2";
    db.seed("organization", { id: "org_2", name: "B", status: "ACTIVE", gdprDeletedAt: null });
    await provisionDedicated("org_2", "415");
    expect(v.twilio).toHaveLength(1);
    await leave();
    await releaseForOrg("org_1");
    expect([v.twilio.length, v.vapi.length]).toEqual([1, 1]);
    expect(JSON.stringify(h.logs)).toContain("given to someone else");
  });

  it("someone who is still a customer keeps the number", async () => {
    await provisionDedicated("org_1", "415");
    await expect(releaseForOrg("org_1")).resolves.toEqual({ released: false });
    expect([v.twilio.length, own().status]).toEqual([1, "ACTIVE"]);
  });

  it("bought in another Twilio account, or without a saved purchase: an error, and still ours", async () => {
    await provisionDedicated("org_1", "415");
    await leave();
    h.secrets = { ...h.secrets, TWILIO_ACCOUNT_SID: `AC${"1".repeat(32)}` };
    v.requests.length = 0;
    await expect(releaseForOrg("org_1")).rejects.toThrow("another Twilio account");
    await db.numberPurchase.deleteMany({ where: {} });
    await expect(releaseForOrg("org_1")).rejects.toThrow("no purchase is saved");
    expect(v.requests).toEqual([]);
    expect(own().status).toBe("ACTIVE");
  });

  it("saving the release fails: the next try saves it", async () => {
    await provisionDedicated("org_1", "415");
    await leave();
    db.failOnce("orgVapiNumber", "update");
    await expect(releaseForOrg("org_1")).rejects.toThrow();
    await expect(releaseForOrg("org_1")).resolves.toEqual({ released: true });
    expect(v.twilio).toEqual([]);
  });

  it.each<Record<string, string>>([{}, { TWILIO_API_KEY: "half" }])("an old number of Vapi's needs no Twilio account: %o", async (twilio) => {
    h.secrets = { VAPI_PRIVATE_KEY: "fake-vapi-key", ...twilio };
    await leave();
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
      await age(11);
    }
    await rotatePoolNumber(id);
    expect([v.twilio.length, v.vapi.length]).toEqual([1, 1]);
    expect(own().e164).not.toBe(e164);
    expect(own()).toMatchObject({ status: "POOL", e164: v.twilio[0].phone_number, vapiPhoneNumberId: v.vapi[0].id });
  });

  it.each(["callora:org_2", "callora:pool::other"])("the replaced number was sold again, to %s: that one stays", async (name) => {
    await addPoolNumber("415");
    await age(60);
    Object.assign(v.twilio[0], { sid: "PNnew", friendly_name: name });
    v.vapi[0].id = "ph_new";
    await rotatePoolNumber(own().id);
    expect(v.twilio.map((n) => n.sid)).toContain("PNnew");
    expect(v.vapi.map((n) => n.id)).toContain("ph_new");
  });

  it("replaced twice: one number, and one open purchase", async () => {
    await addPoolNumber("415");
    await rotatePoolNumber(own().id);
    await db.orgVapiNumber.updateMany({ where: {}, data: { lastRotatedAt: new Date(1) } });
    await rotatePoolNumber(own().id);
    expect([v.twilio.length, v.vapi.length]).toEqual([1, 1]);
    expect(purchases().filter((p: any) => !p.givenBackAt).map((p: any) => p.twilioSid)).toEqual([v.twilio[0].sid]);
  });

  it.each(["twilio buy", "vapi list", "vapi import"])("%s is interrupted: adding again goes on with that number", async (step) => {
    v.fail(step, true);
    await expect(addPoolNumber("415")).rejects.toThrow();
    await addPoolNumber("212");
    expect([v.twilio.length, v.vapi.length, db.rows("orgVapiNumber").length]).toEqual([1, 1, 1]);
    await addPoolNumber("212");
    expect(db.rows("orgVapiNumber")).toHaveLength(2);
  });

  it("two pool numbers, each replaced twice: two numbers, and the daily job leaves them", async () => {
    h.blocked = true; // as SUSPENDED placeholders are
    await addPoolNumber("415");
    await addPoolNumber("212");
    for (const day of [1, 2]) {
      for (const { id } of db.rows("orgVapiNumber")) await rotatePoolNumber(id);
      await db.orgVapiNumber.updateMany({ where: {}, data: { lastRotatedAt: new Date(day) } });
    }
    await age(120);
    const saved = db.rows("orgVapiNumber").map((r: any) => r.e164).sort();
    expect(v.twilio.map((n) => n.phone_number).sort()).toEqual(saved);
    expect(saved).toHaveLength(2);
    await expect(findLeftNumbers()).resolves.toEqual([]);
    expect(JSON.stringify(h.logs)).not.toContain("not in use");
    await expect(releaseForOrg(own().organizationId)).rejects.toThrow("only replaced");
    expect(v.twilio).toHaveLength(2);
  });

  it("another Twilio account: nothing is bought for the replacement", async () => {
    await addPoolNumber("415");
    h.secrets = { ...h.secrets, TWILIO_ACCOUNT_SID: `AC${"1".repeat(32)}` };
    v.requests.length = 0;
    await expect(rotatePoolNumber(own().id)).rejects.toThrow("another Twilio account");
    expect(v.requests).toEqual([]);
  });

  it("an interrupted replacement is reported", async () => {
    await addPoolNumber("415");
    v.fail("vapi import");
    await expect(rotatePoolNumber(own().id)).rejects.toThrow();
    await age(120);
    await expect(findLeftNumbers()).resolves.toEqual([]);
    expect(JSON.stringify(h.logs)).toMatch(new RegExp(`pool:${own().id}:.*not in use`));
  });

  it("two replacements or releases at once: one is told to wait", async () => {
    await addPoolNumber("415");
    const { id } = own();
    await provisionDedicated("org_1", "415");
    await leave();
    for (const run of [() => rotatePoolNumber(id), () => releaseForOrg("org_1")]) {
      const all = await Promise.allSettled([run(), run()]);
      expect(all.filter((r) => r.status === "rejected").map((r: any) => r.reason.name)).toEqual(["NumberBusyError"]);
    }
  });

  it("two requests at once: the second is told to wait", async () => {
    const all = await Promise.allSettled([addPoolNumber("415"), addPoolNumber("415")]);
    expect(all.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(v.twilio).toHaveLength(1);
  });

  it("prefers the area code, then any", async () => {
    const row = { status: "POOL", spamScore: 0, provisionedAt: new Date(0), lastRotatedAt: null };
    db.seed("orgVapiNumber", { ...row, id: "a", organizationId: "a", areaCode: "212", vapiPhoneNumberId: "ph_212", e164: "+12125550100" });
    db.seed("orgVapiNumber", { ...row, id: "b", organizationId: "b", areaCode: "415", vapiPhoneNumberId: "ph_415", e164: "+14155550100" });
    await expect(pickPoolNumber("415")).resolves.toMatchObject({ vapiPhoneNumberId: "ph_415" });
    await expect(pickPoolNumber("999")).resolves.not.toBeNull();
  });
});

describe("a purchase whose result isn't known (CAL-246)", () => {
  const interrupted = async () => {
    v.lateList(true);
    v.fail("twilio buy", true);
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow();
  };

  it("is saved before Twilio is asked", async () => {
    await interrupted();
    expect(purchases()).toMatchObject([{ name: "callora:org_1", accountSid: TWILIO.TWILIO_ACCOUNT_SID }]);
  });

  it("neither buys nor releases while the list may be late, then goes on with the number", async () => {
    await interrupted();
    await expect(provisionDedicated("org_1", "415")).rejects.toMatchObject({ name: "NumberBusyError" });
    v.lateList(false);
    await provisionDedicated("org_1", "415");
    expect([v.twilio.length, purchases()[0].twilioSid]).toEqual([1, v.twilio[0].sid]);
  });

  it("a release waits too, and then finds it", async () => {
    await interrupted();
    await leave();
    await expect(releaseForOrg("org_1")).rejects.toMatchObject({ name: "NumberBusyError" });
    v.lateList(false);
    await releaseForOrg("org_1");
    expect(v.twilio).toEqual([]);
  });

  it("the list shows nothing for ten minutes: it wasn't bought", async () => {
    v.fail("twilio buy");
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow();
    await age(9);
    await expect(provisionDedicated("org_1", "415")).rejects.toMatchObject({ name: "NumberBusyError" });
    await age(11);
    await provisionDedicated("org_1", "415");
    expect(v.twilio).toHaveLength(1);
  });

  it("Twilio refused it: the next try needn't wait, but after a time-out it must", async () => {
    for (const [status, name] of [[400, "TwilioError"], [408, "TwilioError"], [400, "NumberBusyError"]] as const) {
      v.fail("twilio buy", false, status);
      await expect(provisionDedicated("org_1", "415")).rejects.toMatchObject({ name });
    }
  });

  it("bought and saved, but not listed yet: imported, not bought again", async () => {
    v.lateList(true);
    v.fail("vapi import");
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow();
    await provisionDedicated("org_1", "415");
    expect([v.twilio.length, v.vapi.length]).toEqual([1, 1]);
    await leave();
    await releaseForOrg("org_1");
    expect([v.twilio, v.vapi]).toEqual([[], []]);
  });

  it("listed after more than ten minutes: the daily job reports it, and gives nothing back", async () => {
    await interrupted();
    await age(11);
    await provisionDedicated("org_1", "415");
    v.lateList(false);
    expect(v.twilio).toHaveLength(2);
    v.twilio.push({ sid: "PNforeign", phone_number: "+14155550188", friendly_name: "mine" });
    await expect(reportUnknownNumbers()).resolves.toBe(1);
    expect(JSON.stringify(h.logs)).toContain(v.twilio[0].sid);
    expect(v.twilio).toHaveLength(3);
  });

  it("sold again to someone else, under any name: stays", async () => {
    await provisionDedicated("org_1", "415");
    await age(60);
    Object.assign(v.twilio[0], { sid: "PNnew", friendly_name: "theirs" });
    v.vapi[0].id = "ph_new";
    await leave();
    await releaseForOrg("org_1");
    expect(v.twilio.map((n) => n.sid)).toEqual(["PNnew"]);
    expect(v.vapi.map((n) => n.id)).toEqual(["ph_new"]);
  });

  it("two numbers with one name are reported, and both given back", async () => {
    await provisionDedicated("org_1", "415");
    v.twilio.push({ sid: "PNsecond", phone_number: "+14155550199", friendly_name: "callora:org_1" });
    await leave();
    await releaseForOrg("org_1");
    expect(v.twilio).toEqual([]);
    expect(JSON.stringify(h.logs)).toContain("more than one number");
  });

  it.each(["blocked", "deleted"])("%s meanwhile: the retry gives it back", async (how) => {
    v.fail("vapi import");
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow();
    if (how === "blocked") h.blocked = true;
    else await leave();
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow(/is (blocked|closed)/);
    expect(v.twilio).toEqual([]);
  });
});

describe("the daily search for numbers nobody gave back", () => {
  it("finds a deleted customer's number, whoever sold it, and not a customer's", async () => {
    await provisionDedicated("org_1", "415");
    await age(120);
    db.seed("organization", { id: "org_2", gdprDeletedAt: new Date() });
    db.seed("orgVapiNumber", { id: "n2", organizationId: "org_2", status: "ACTIVE", provider: "vapi" });
    await expect(findLeftNumbers()).resolves.toEqual(["org_2"]);
    await leave();
    await expect(findLeftNumbers()).resolves.toEqual(expect.arrayContaining(["org_1", "org_2"]));
    await releaseForOrg("org_1");
    await expect(findLeftNumbers()).resolves.toEqual(["org_2"]);
  });

  it("a blocked customer keeps a number in use, but not one that was never finished", async () => {
    await provisionDedicated("org_1", "415");
    await age(120);
    h.blocked = true;
    await expect(findLeftNumbers()).resolves.toEqual([]);
    await db.orgVapiNumber.deleteMany({ where: {} });
    await expect(findLeftNumbers()).resolves.toEqual(["org_1"]);
  });

  it("an unfinished one of a customer or of the pool is reported, not released", async () => {
    for (const buy of [() => provisionDedicated("org_1", "415"), () => addPoolNumber("415")]) {
      v.fail("vapi import");
      await expect(buy()).rejects.toThrow();
    }
    await expect(findLeftNumbers()).resolves.toEqual([]);
    expect(JSON.stringify(h.logs)).not.toContain("not in use");
    await age(120);
    await expect(findLeftNumbers()).resolves.toEqual([]);
    expect(JSON.stringify(h.logs)).toMatch(/org_1.*415_.*not in use/);
  });
});

describe("what onboarding is told (CAL-179)", () => {
  const setup = () => db.rows("tenantProvisioning")[0];
  beforeEach(() => db.seed("tenantProvisioning", { id: "tp", organizationId: "org_1", status: "PENDING", steps: { customer: "done" }, failureReason: null }));
  // Nothing here may touch another customer, whatever their status.
  const OTHERS = ["PENDING", "PROVISIONING", "FAILED", "READY"].map((status) => ({ id: `tp-${status}`, organizationId: `other-${status}`, status, vapiPhoneE164: "theirs" }));
  beforeEach(() => db.seed("tenantProvisioning", ...OTHERS));
  afterEach(() => expect(db.rows("tenantProvisioning").slice(1)).toEqual(OTHERS));

  it("is saved together with the number, or not at all", async () => {
    db.failOnce("organization", "update");
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow();
    expect([setup().status, own()]).toEqual(["PROVISIONING", undefined]);
  });

  it("a number that is being released isn't reported as ready", async () => {
    await provisionDedicated("org_1", "415");
    await db.tenantProvisioning.updateMany({ where: { id: "tp" }, data: { status: "FAILED" } });
    await leave();
    const [released, asked] = await Promise.allSettled([releaseForOrg("org_1"), provisionDedicated("org_1", "415")]);
    expect([released.status, asked.status]).toEqual(["fulfilled", "rejected"]);
    expect(setup().status).not.toBe("READY");
  });

  it("under way, then ready with the number, then free to start again after a release", async () => {
    v.fail("vapi import");
    await expect(provisionDedicated("org_1", "415")).rejects.toThrow();
    expect(setup().status).toBe("PROVISIONING");
    const { e164, vapiPhoneNumberId } = await provisionDedicated("org_1", "415");
    expect(setup()).toMatchObject({
      status: "READY", vapiPhoneE164: e164, vapiPhoneNumberId,
      steps: { customer: "done", phoneNumber: "done", assistant: "done", attach: "done" },
    });
    await leave();
    await releaseForOrg("org_1");
    expect(setup()).toMatchObject({ status: "PENDING", vapiPhoneE164: null, vapiPhoneNumberId: null });
  });

  it("a number that was there already counts as ready", async () => {
    await provisionDedicated("org_1", "415");
    await db.tenantProvisioning.updateMany({ where: { id: "tp" }, data: { status: "FAILED" } });
    h.on.NUMBER_PURCHASES_ENABLED = false;
    await provisionDedicated("org_1", "415");
    expect(setup().status).toBe("READY");
  });

  it("failed only once the queue gives up, and never over a finished setup", async () => {
    await setupStopped("org_1", "why");
    expect(setup()).toMatchObject({ status: "FAILED", failureReason: "why" });
    await provisionDedicated("org_1", "415");
    await setupStopped("org_1", "why");
    await setupStopped("org_1", null);
    expect(setup()).toMatchObject({ status: "READY", failureReason: null });
  });
});

describe("a cancelled customer (D-024)", () => {
  const inDays = async (days: number, run: () => Promise<unknown>) => {
    vi.useFakeTimers({ now: Date.now() + days * 86_400_000, toFake: ["Date"] });
    try {
      return await run();
    } finally {
      vi.useRealTimers();
    }
  };
  const status = (org: string, sub: string) =>
    Promise.all([
      db.organization.update({ where: { id: "org_1" }, data: { status: org } }),
      db.subscription.updateMany({ where: {}, data: { status: sub } }),
    ]);
  beforeEach(async () => {
    db.seed("subscription", { id: "s", organizationId: "org_1", status: "ACTIVE" });
    await provisionDedicated("org_1", "415");
    h.blocked = true;
  });

  it.each(["CANCELED", "SUSPENDED"])("%s: the number goes after 30 days, not before", async (orgStatus) => {
    await status(orgStatus, "CANCELED");
    expect(await findLeftNumbers()).toEqual([]);
    expect(await inDays(29, findLeftNumbers)).toEqual([]);
    expect(await inDays(29, () => releaseForOrg("org_1"))).toEqual({ released: false });
    expect(await inDays(31, findLeftNumbers)).toEqual(["org_1"]);
    expect(await inDays(31, () => releaseForOrg("org_1"))).toEqual({ released: true });
    expect(v.twilio).toEqual([]);
  });

  it("back before the job runs: the number stays, and the date is forgotten", async () => {
    await status("CANCELED", "CANCELED");
    await findLeftNumbers();
    await status("ACTIVE", "ACTIVE");
    expect(await inDays(31, () => releaseForOrg("org_1"))).toEqual({ released: false });
    expect(await inDays(31, findLeftNumbers)).toEqual([]);
    expect(own().releaseAfter).toBeNull();
    // Cancelled again: another 30 days.
    await status("CANCELED", "CANCELED");
    expect(await inDays(31, findLeftNumbers)).toEqual([]);
    expect(await inDays(62, findLeftNumbers)).toEqual(["org_1"]);
  });

  it.each([["PAST_DUE", "PAST_DUE"], ["SUSPENDED", "ACTIVE"], ["ACTIVE", "CANCELED"]])("%s with a subscription that is %s: stays", async (o, sub) => {
    await status(o, sub);
    for (const day of [0, 31, 62]) expect(await inDays(day, findLeftNumbers)).toEqual([]);
    await expect(releaseForOrg("org_1")).resolves.toEqual({ released: false });
  });

  it("a new number after a release starts without a date", async () => {
    await status("CANCELED", "CANCELED");
    await findLeftNumbers();
    await inDays(31, () => releaseForOrg("org_1"));
    h.blocked = false;
    await status("ACTIVE", "ACTIVE");
    await provisionDedicated("org_1", "415");
    expect(own()).toMatchObject({ status: "ACTIVE", releaseAfter: null });
  });
});

it("the lock outlasts every request of the longest job", async () => {
  await addPoolNumber("415");
  v.requests.length = 0;
  h.limits.length = 0;
  v.soldOut.add("415");
  await rotatePoolNumber(own().id);
  // 20 seconds is the longest limit of a single request.
  expect(h.limits[0]).toBe(LOCK_MS);
  expect(LOCK_MS).toBeGreaterThanOrEqual(v.requests.length * 20_000);
});

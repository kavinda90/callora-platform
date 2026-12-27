/**
 * CAL-091: the browser's half of "charged once". One key per attempt, kept until
 * the outcome is known (frontend/src/lib/topupKey.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  payTopup,
  readTopup,
  type TopupRequest,
  type TopupResult,
} from "../frontend/src/lib/topupKey";

let stored: Map<string, string>;
/** Which storage calls throw, as a blocked or full storage does. */
let blocked: { get?: boolean; set?: boolean; remove?: boolean };

const localStorage = {
  getItem: (k: string) => {
    if (blocked.get) throw new Error("SecurityError");
    return stored.get(k) ?? null;
  },
  setItem: (k: string, v: string) => {
    if (blocked.set) throw new Error("QuotaExceededError");
    stored.set(k, v);
  },
  removeItem: (k: string) => {
    if (blocked.remove) throw new Error("SecurityError");
    stored.delete(k);
  },
};

let n = 0;
let scope = "";
beforeEach(() => {
  stored = new Map();
  blocked = {};
  // The module keeps what storage refused, so every test has its own user.
  scope = `org${++n}:user${n}`;
  vi.stubGlobal("window", { localStorage });
});
afterEach(() => void vi.unstubAllGlobals());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OK: TopupResult = { status: "succeeded", alreadyApplied: false };
const PENDING: TopupResult = { status: "pending", error: "We couldn't confirm this payment yet." };
const OTHER_KEY = "11111111-1111-4111-8111-111111111111";

/** Answers in turn, keeps what was sent. The last answer repeats. */
function server(...answers: (TopupResult | Error)[]) {
  const sent: TopupRequest[] = [];
  const send = async (request: TopupRequest) => {
    sent.push(request);
    const answer = answers.length > 1 ? answers.shift()! : answers[0];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { sent, send };
}

const press = (
  send: (r: TopupRequest) => Promise<TopupResult>,
  more: { scope?: string; shownCents?: number; checking?: boolean; firstTopUp?: boolean } = {}
) => payTopup({ scope, shownCents: 2500, checking: false, send, ...more });

describe("the key is stored before anything is sent", () => {
  it("is in storage while the request is under way, so a reload keeps it", async () => {
    let during: unknown;
    await press(async (r) => {
      during = readTopup(scope);
      expect(r.key).toMatch(UUID);
      expect(r.amountCents).toBe(2500);
      return OK;
    });
    expect(during).toEqual({ key: expect.stringMatching(UUID), amountCents: 2500 });
  });

  it("passes firstTopUp on", async () => {
    const s = server(OK);
    await press(s.send, { firstTopUp: true });
    expect(s.sent[0].firstTopUp).toBe(true);
  });

  it("makes a valid key without crypto.randomUUID (plain http)", async () => {
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: real.getRandomValues.bind(real) });
    const s = server(OK);
    await press(s.send);
    expect(s.sent[0].key).toMatch(UUID);
  });
});

describe("kept while the outcome is unknown", () => {
  it.each(["pending", "unknown", "refused"] as const)("%s: the next press sends the same key", async (status) => {
    const s = server({ status, error: "why" });
    const report = await press(s.send);
    expect(report).toMatchObject({ status, unfinished: true, amountCents: 2500 });
    await press(s.send, { checking: true });
    expect(s.sent[1].key).toBe(s.sent[0].key);
  });

  it("a send that throws keeps the attempt", async () => {
    const s = server(new Error("Failed to fetch"), OK);
    await expect(press(s.send)).rejects.toThrow("Failed to fetch");
    expect(readTopup(scope)).not.toBeNull();
    await press(s.send);
    expect(s.sent[1].key).toBe(s.sent[0].key);
  });
});

describe("cleared on a final answer", () => {
  it.each([
    OK,
    { status: "declined", error: "no" },
    { status: "expired", error: "no" },
    { status: "amount_mismatch", error: "no" },
  ] as TopupResult[])("$status: the next press is a new attempt", async (result) => {
    const s = server(result);
    const report = await press(s.send);
    expect(report).toMatchObject({ status: result.status, unfinished: false });
    expect(readTopup(scope)).toBeNull();
    expect(stored.size).toBe(0);
    await press(s.send);
    expect(s.sent[1].key).not.toBe(s.sent[0].key);
  });

  it("leaves a newer attempt that another tab stored meanwhile", async () => {
    const newer = { key: OTHER_KEY, amountCents: 2500 };
    await press(async () => {
      stored.set(`callora:topup:${scope}`, JSON.stringify(newer));
      return OK;
    });
    expect(readTopup(scope)).toEqual(newer);
  });
});

describe("the server has another unfinished attempt", () => {
  const unfinished = (amountCents: number, key = OTHER_KEY): TopupResult => ({
    status: "unfinished",
    key,
    amountCents,
    error: "An earlier top-up isn't confirmed yet.",
  });

  it("with the same amount: continues with the server's key, once", async () => {
    const s = server(unfinished(2500), PENDING);
    const report = await press(s.send);
    expect(s.sent.map((r) => r.key)).toEqual([expect.stringMatching(UUID), OTHER_KEY]);
    expect(readTopup(scope)).toEqual({ key: OTHER_KEY, amountCents: 2500 });
    expect(report.message).toMatch(/earlier \$25 payment/);
  });

  it("clears that key when it turns out to be settled", async () => {
    const s = server(unfinished(2500), OK);
    const report = await press(s.send);
    expect(report).toMatchObject({ status: "succeeded", unfinished: false });
    expect(report.message).toMatch(/earlier \$25 payment/);
    expect(readTopup(scope)).toBeNull();
  });

  it("with another amount: stored for the button, not sent", async () => {
    const s = server(unfinished(5000), OK);
    const report = await press(s.send);
    expect(s.sent).toHaveLength(1);
    expect(report).toMatchObject({ status: "unfinished", amountCents: 5000, unfinished: true });
    expect(report.message).toMatch(/\$50.*Nothing was charged now/);
    expect(readTopup(scope)).toEqual({ key: OTHER_KEY, amountCents: 5000 });
    // The button now shows $50, and that press sends it.
    await press(s.send, { shownCents: 5000, checking: true });
    expect(s.sent[1]).toMatchObject({ key: OTHER_KEY, amountCents: 5000 });
  });

  it("does not go round in circles when the second answer is unfinished too", async () => {
    const second = "22222222-2222-4222-8222-222222222222";
    const s = server(unfinished(2500), unfinished(2500, second));
    const report = await press(s.send);
    expect(s.sent).toHaveLength(2);
    expect(report).toMatchObject({ status: "unfinished", unfinished: true });
    expect(readTopup(scope)?.key).toBe(second);
  });
});

describe("two tabs", () => {
  it("a second tab presses while the first waits: the same key", async () => {
    let finish!: (r: TopupResult) => void;
    const keys: string[] = [];
    const first = press((r) => {
      keys.push(r.key);
      return new Promise<TopupResult>((ok) => (finish = ok));
    });
    const s = server(PENDING);
    await press(s.send);
    expect(s.sent[0].key).toBe(keys[0]);
    finish(OK);
    await first;
    expect(readTopup(scope)).toBeNull();
  });

  it("a stale Check button sends nothing after the other tab settled the payment", async () => {
    await press(server(PENDING).send);
    await press(server(OK).send, { checking: true });
    const stale = server(OK);
    const report = await press(stale.send, { checking: true });
    expect(stale.sent).toEqual([]);
    expect(report).toMatchObject({ unfinished: false });
    expect(report.message).toMatch(/Nothing was charged now/);
  });

  it("an amount that isn't on the button is never sent", async () => {
    await press(server(PENDING).send, { shownCents: 5000 });
    const s = server(OK);
    const report = await press(s.send, { shownCents: 2500 });
    expect(s.sent).toEqual([]);
    expect(report).toMatchObject({ status: "unfinished", amountCents: 5000, unfinished: true });
  });
});

describe("storage that is blocked", () => {
  it.each([
    ["all of it", { get: true, set: true, remove: true }],
    ["only writing", { set: true }],
  ])("%s: the key still lasts until a final answer", async (_name, what) => {
    blocked = what;
    const s = server(PENDING, PENDING, OK, OK);
    await press(s.send);
    await press(s.send, { checking: true });
    await press(s.send, { checking: true });
    expect(new Set(s.sent.map((r) => r.key)).size).toBe(1);
    expect(readTopup(scope)).toBeNull();
    await press(s.send);
    expect(s.sent[3].key).not.toBe(s.sent[0].key);
  });

  it("removing fails: a settled key is not sent again", async () => {
    await press(server(PENDING).send);
    blocked = { remove: true };
    const s = server(OK);
    await press(s.send);
    await press(s.send);
    expect(s.sent[1].key).not.toBe(s.sent[0].key);
  });

  it.each(["not json", "null", '{"key":1,"amountCents":2500}', '{"key":"x"}', "[]"])(
    "a stored value that makes no sense (%s) counts as none",
    async (value) => {
      stored.set(`callora:topup:${scope}`, value);
      expect(readTopup(scope)).toBeNull();
    }
  );
});

describe("another organisation or user in the same browser", () => {
  it.each(["orgA:user2", "orgB:user1"])("%s does not get orgA:user1's key, and settling leaves it", async (other) => {
    const mine = server(PENDING);
    await press(mine.send, { scope: "orgA:user1", shownCents: 2500 });
    const theirs = server(OK);
    await press(theirs.send, { scope: other });
    expect(theirs.sent[0].key).not.toBe(mine.sent[0].key);
    expect(readTopup("orgA:user1")?.key).toBe(mine.sent[0].key);
  });
});

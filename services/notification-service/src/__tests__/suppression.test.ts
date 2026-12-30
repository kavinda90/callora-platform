/**
 * CAL-033 — upsertSuppression(): reason precedence, create races, the dead-org
 * (P2003) fallback and tenant scoping.
 *
 * The fake can't show that Postgres re-checks the UPDATE's WHERE after waiting on
 * a row lock, or which codes Postgres really raises (security-reviewer's check).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeDb, type Row } from "./helpers/fakePrisma.js";
import { upsertSuppression, type SuppressionReason } from "../lib/suppression.js";

vi.mock("@callora/shared", async () => ({ ...(await vi.importActual<object>("@callora/shared")), prisma: (await import("./helpers/fakePrisma.js")).fakeDb.client }));

const EMAIL = "gone@example.test";
// Weakest first. Written out here so the test doesn't share the code's table.
const ORDER: SuppressionReason[] = ["MANUAL", "BOUNCED", "UNSUBSCRIBED", "COMPLAINED"];
const rank = (r: SuppressionReason) => ORDER.indexOf(r);

const stored = (organizationId: string | null, reason: string, source = "OLD"): Row => ({
  email: EMAIL,
  organizationId,
  reason,
  source,
});
const rows = () =>
  fakeDb.rows("emailSuppression").map(({ email, organizationId, reason, source }) => ({ email, organizationId, reason, source }));
const write = (organizationId: string | null, reason: SuppressionReason, source = "NEW", email = EMAIL) =>
  upsertSuppression({ email, organizationId, reason, source });
const coded = (code: string) => Object.assign(new Error(`failed for ${EMAIL} (${code})`), { code });
const s = () => fakeDb.client.emailSuppression;

/** Hold the first two `findFirst` calls until both have read. */
function barrier(): void {
  const read = s().findFirst.getMockImplementation()!;
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  s().findFirst.mockImplementation((args) => {
    const n = ++arrived;
    if (n === 2) release();
    if (n > 2) return read(args);
    const found = Promise.resolve(read(args));
    return gate.then(() => found) as never;
  });
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fakeDb.reset();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  // No write may go out unscoped, and the unconditional upsert is gone.
  for (const [a] of [...s().findFirst.mock.calls, ...s().updateMany.mock.calls]) {
    expect(a.where?.organizationId).not.toBeUndefined();
  }
  for (const [a] of s().create.mock.calls) expect(a.data?.organizationId).not.toBeUndefined();
  expect(s().upsert).not.toHaveBeenCalled();
  expect(fakeDb.client.$transaction).not.toHaveBeenCalled();
  warn.mockRestore();
});

const scopes: Array<[string, string | null]> = [
  ["org", "org-1"],
  ["global", null],
];

describe.each(scopes)("reason precedence on an %s row", (_label, org) => {
  const pairs = ORDER.flatMap((before) => ORDER.map((next) => [before, next] as const));

  it.each(pairs)("stored %s, then %s", async (before, next) => {
    fakeDb.seed("emailSuppression", stored(org, before));

    await write(org, next);

    const wins = rank(next) >= rank(before);
    expect(rows()).toEqual([stored(org, wins ? next : before, wins ? "NEW" : "OLD")]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["LEGACY", "complained", "manual", ""])("never overwrites the unlisted stored reason '%s'", async (reason) => {
    fakeDb.seed("emailSuppression", stored(org, reason));
    for (const next of ORDER) await write(org, next);
    expect(rows()).toEqual([stored(org, reason)]);
  });

  it.each(ORDER)("puts the precedence for %s in the UPDATE's WHERE", async (next) => {
    fakeDb.seed("emailSuppression", stored(org, "MANUAL"));

    await write(org, next);

    expect(s().updateMany).toHaveBeenCalledTimes(1);
    const [[args]] = s().updateMany.mock.calls;
    const { reason, ...where } = args.where as { reason: { in: string[] } };
    expect(where).toStrictEqual({ email: EMAIL, organizationId: org });
    expect([...reason.in].sort()).toEqual(ORDER.slice(0, rank(next) + 1).sort());
    expect(args.data).toStrictEqual({ reason: next, source: "NEW" });
    expect(s().update).not.toHaveBeenCalled();
  });

  it.each(["MANUAL", "BOUNCED"])(
    "keeps a complaint committed between a bounce's read (%s) and its write",
    async (before) => {
      fakeDb.seed("emailSuppression", stored(org, before));
      const read = s().findFirst.getMockImplementation()!;
      s().findFirst.mockImplementationOnce((args) => {
        const stale = Promise.resolve(read(args));
        return stale.then(async (row) => {
          await write(org, "COMPLAINED", "RACE");
          return row;
        }) as never;
      });

      await write(org, "BOUNCED");

      expect(rows()).toEqual([stored(org, "COMPLAINED", "RACE")]);
    },
  );
});

describe.each(scopes)("a block set by hand is removed while a stronger one is saved, %s row (CAL-312)", (_label, org) => {
  const removeAfterRead = (times: number) => {
    const read = s().findFirst.getMockImplementation()!;
    s().findFirst.mockImplementation(((args: never) => {
      if (times-- <= 0) return read(args);
      // Read as there, but gone by now: the table is empty.
      return Promise.resolve(stored(org, "MANUAL"));
    }) as never);
  };

  it("the stronger one is there afterwards", async () => {
    removeAfterRead(1);
    await write(org, "UNSUBSCRIBED");
    expect(rows()).toEqual([stored(org, "UNSUBSCRIBED", "NEW")]);
  });

  it("fails if it keeps changing, so that it is tried again", async () => {
    s().findFirst.mockImplementation((async () => stored(org, "MANUAL")) as never);
    await expect(write(org, "COMPLAINED")).rejects.toThrow("not saved");
    expect(s().updateMany).toHaveBeenCalledTimes(5);
  });
});

describe("create against create", () => {
  it.each<[SuppressionReason, SuppressionReason]>([
    ["BOUNCED", "COMPLAINED"],
    ["COMPLAINED", "BOUNCED"],
    ["BOUNCED", "UNSUBSCRIBED"],
    ["UNSUBSCRIBED", "BOUNCED"],
  ])("org row, %s first then %s: one row with the higher reason and no error", async (first, second) => {
    barrier();

    await Promise.all([write("org-1", first, first), write("org-1", second, second)]);

    const winner = rank(first) > rank(second) ? first : second;
    expect(s().create).toHaveBeenCalledTimes(2); // both really raced
    expect(rows()).toEqual([stored("org-1", winner, winner)]);
  });

  it("org row, two equal writers: one row and no error", async () => {
    barrier();
    await Promise.all([write("org-1", "BOUNCED"), write("org-1", "BOUNCED")]);
    expect(rows()).toEqual([stored("org-1", "BOUNCED", "NEW")]);
  });

  it("global row: two rows are possible, one COMPLAINED, and a later complaint marks both", async () => {
    barrier();
    await Promise.all([write(null, "BOUNCED"), write(null, "COMPLAINED")]);
    expect(rows().map((r) => r.reason).sort()).toEqual(["BOUNCED", "COMPLAINED"]);

    await write(null, "COMPLAINED", "LATER");
    expect(rows()).toEqual([stored(null, "COMPLAINED", "LATER"), stored(null, "COMPLAINED", "LATER")]);

    await write(null, "BOUNCED", "LAST");
    expect(rows().map((r) => r.reason)).toEqual(["COMPLAINED", "COMPLAINED"]);
  });

  it.each([new Error("database unavailable"), coded("P2024")])(
    "rethrows a create error that isn't P2002 (%s) without updating",
    async (error) => {
      fakeDb.failOnce("emailSuppression", "create", error);
      await expect(write("org-1", "BOUNCED")).rejects.toBe(error);
      expect(s().updateMany).not.toHaveBeenCalled();
      expect(rows()).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    },
  );
});

describe("an organisation that no longer exists (P2003)", () => {
  it("writes a global row with the same reason and source, and one warning without the address", async () => {
    fakeDb.failOnce("emailSuppression", "create", coded("P2003"));

    await write("org-dead", "BOUNCED", "RESEND_WEBHOOK", "Gone@Example.test");

    expect(rows()).toEqual([stored(null, "BOUNCED", "RESEND_WEBHOOK")]);
    expect(warn.mock.calls).toStrictEqual([
      [expect.any(String), { organizationId: "org-dead", reason: "BOUNCED", source: "RESEND_WEBHOOK" }],
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("@");
  });

  it.each(ORDER.flatMap((before) => ORDER.map((next) => [before, next] as const)))(
    "applies precedence to the global row: stored %s, then %s",
    async (before, next) => {
      fakeDb.seed("emailSuppression", stored(null, before));
      fakeDb.failOnce("emailSuppression", "create", coded("P2003"));

      await write("org-dead", next);

      const wins = rank(next) >= rank(before);
      expect(rows()).toEqual([stored(null, wins ? next : before, wins ? "NEW" : "OLD")]);
    },
  );

  it("does not retry a P2003 on a global write", async () => {
    const error = coded("P2003");
    fakeDb.failOnce("emailSuppression", "create", error);

    await expect(write(null, "COMPLAINED")).rejects.toBe(error);

    expect(s().create).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("rethrows when the fallback write fails too", async () => {
    const second = coded("P2003");
    fakeDb.failOnce("emailSuppression", "create", coded("P2003"));
    fakeDb.failOnce("emailSuppression", "create", second);

    await expect(write("org-dead", "BOUNCED")).rejects.toBe(second);

    expect(s().create).toHaveBeenCalledTimes(2);
    expect(rows()).toEqual([]);
  });

  it.each(["findFirst", "create", "updateMany"] as const)(
    "rethrows any other error from %s and writes no global row",
    async (method) => {
      if (method === "updateMany") fakeDb.seed("emailSuppression", stored("org-1", "MANUAL"));
      const before = rows();
      for (const error of [new Error("database unavailable"), coded("P2024"), coded("P2025")]) {
        fakeDb.failOnce("emailSuppression", method, error);
        await expect(write("org-1", "BOUNCED")).rejects.toBe(error);
      }
      expect(rows()).toEqual(before);
      expect(warn).not.toHaveBeenCalled();
    },
  );
});

describe("tenant scoping", () => {
  // MANUAL everywhere: a write that lost its scope would overwrite all of them.
  const orgA = stored("org-a", "MANUAL");
  const orgB = stored("org-b", "MANUAL");
  const global = stored(null, "MANUAL");

  it("a write for org-b leaves org-a's row and the global row alone", async () => {
    fakeDb.seed("emailSuppression", orgA, orgB, global);
    await write("org-b", "COMPLAINED");
    expect(rows()).toEqual([orgA, stored("org-b", "COMPLAINED", "NEW"), global]);
  });

  it("a global write leaves every org's row alone", async () => {
    fakeDb.seed("emailSuppression", orgA, orgB, global);
    await write(null, "COMPLAINED");
    expect(rows()).toEqual([orgA, orgB, stored(null, "COMPLAINED", "NEW")]);
  });

  it("the dead-org fallback leaves other orgs' rows alone", async () => {
    fakeDb.seed("emailSuppression", orgA);
    fakeDb.failOnce("emailSuppression", "create", coded("P2003"));
    await write("org-dead", "COMPLAINED");
    expect(rows()).toEqual([orgA, stored(null, "COMPLAINED", "NEW")]);
  });

  it.each([
    ["with no global row", [orgA, orgB]],
    ["with a global row", [orgA, orgB, global]],
  ])("an undefined org is a global write and touches no org row (%s)", async (_label, seeded) => {
    fakeDb.seed("emailSuppression", ...seeded);

    await write(undefined as unknown as null, "COMPLAINED");

    expect(rows()).toEqual([orgA, orgB, stored(null, "COMPLAINED", "NEW")]);
  });
});

describe("address", () => {
  it.each(scopes)("lower-cases it on the %s create, find and update", async (_label, org) => {
    await write(org, "BOUNCED", "OLD", "Gone@Example.TEST");
    await write(org, "COMPLAINED", "NEW", "GONE@example.test");
    expect(rows()).toEqual([stored(org, "COMPLAINED", "NEW")]);
  });
});

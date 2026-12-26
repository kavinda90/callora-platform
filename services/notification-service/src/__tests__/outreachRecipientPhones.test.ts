/**
 * CAL-097: an outreach recipient whose phone can't be called as written is
 * refused with a reason; the good ones are saved with the text as typed.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";
import { PHONE_NOT_CALLABLE, PHONE_PROBLEMS } from "@callora/shared";

const h = vi.hoisted(() => ({ db: null as unknown }));

type Row = Record<string, unknown>;
interface Db {
  prisma: unknown;
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
}
interface Helper {
  createTenantDb(): Db;
  call(router: Router, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
}

vi.mock("@callora/shared", async () => {
  const helper = await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb");
  const db = helper.createTenantDb();
  h.db = db;
  return {
    ...(await vi.importActual<object>("../../../../tests/_stubs/callora-shared")),
    prisma: db.prisma,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
});
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: "user-a", organizationId: "org-a", email: "a@a.test", role: "ADMIN" };
    next();
  },
}));
vi.mock("../lib/audit.js", () => ({ writeAuditLog: async () => undefined }));

import router from "../routes/outreachSequences.js";

const db = () => h.db as Db;
const add = async (recipients: Row[], sequence = "seq-a") =>
  (await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb")).call(
    router,
    "POST",
    `/${sequence}/recipients`,
    { recipients }
  );
const stored = () => db().rows("outreachRecipient").map((r) => [r.email, r.phone]);

beforeEach(() => {
  db().reset();
  db().seed("outreachSequence", { id: "seq-a", organizationId: "org-a", deletedAt: null, totalRecipients: 0 });
  db().seed("outreachSequence", { id: "seq-b", organizationId: "org-b", deletedAt: null, totalRecipients: 0 });
});

describe("POST /outreach/sequences/:id/recipients", () => {
  it("saves the good ones as typed and names the refused ones by row and reason only", async () => {
    const res = await add([
      { phone: "(415) 555-0101" },
      { phone: "+1 415 555 0102 ext 5" },
      { phone: "020 7946 0958" },
      { email: "Bad@x.test", phone: "415-555-0103 mobile" },
      { email: "Mail@x.test" },
      { email: "null@x.test", phone: null },
      { email: "empty@x.test", phone: "" },
      { email: "blank@x.test", phone: "   " },
      {},
      // Over 40 characters: refused alone, not with the whole request.
      { phone: `415 555 0104${" ".repeat(40)}.` },
      { phone: " +44 20 7946 0958 " },
    ]);

    expect(res.status).toBe(200);
    const hint = " To send email only, leave the phone number empty.";
    expect(res.body).toEqual({
      inserted: 6,
      skipped: 5,
      refusedCount: 4,
      refused: [
        { row: 2, reason: PHONE_NOT_CALLABLE },
        { row: 3, reason: PHONE_PROBLEMS.no_country_code },
        { row: 4, reason: PHONE_PROBLEMS.not_a_number + hint },
        { row: 10, reason: PHONE_PROBLEMS.not_a_number },
      ],
    });
    expect(stored()).toEqual([
      [null, "(415) 555-0101"],
      ["mail@x.test", null],
      ["null@x.test", null],
      ["empty@x.test", null],
      ["blank@x.test", null],
      [null, " +44 20 7946 0958 "],
    ]);
    expect(db().row("outreachSequence", "seq-a")!.totalRecipients).toBe(6);
  });

  it("lists the first 100 refused rows and counts them all", async () => {
    const res = await add(Array.from({ length: 120 }, () => ({ phone: "x" })));
    expect(res.body.refused).toHaveLength(100);
    expect(res.body).toMatchObject({ inserted: 0, skipped: 120, refusedCount: 120 });
  });

  it("another organisation's sequence: 404, nothing stored", async () => {
    expect((await add([{ phone: "4155550101" }], "seq-b")).status).toBe(404);
    expect(stored()).toEqual([]);
  });
});

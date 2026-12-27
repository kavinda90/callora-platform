/**
 * CAL-097: the campaign import takes only numbers that need no interpreting,
 * stores them as before, and says which rows it refused without repeating them.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { PHONE_NOT_CALLABLE, PHONE_PROBLEMS, parsePhone } from "@callora/shared";
import router from "../routes/campaigns.js";

const h = vi.hoisted(() => {
  const leads: Record<string, unknown>[] = [];
  const campaign = {
    findUnique: async ({ where }: any) =>
      where.id === "camp-a" && where.organizationId === "org-a" ? { id: "camp-a" } : null,
    updateMany: vi.fn(async (_args: any) => ({ count: 1 })),
  };
  const lead = {
    findMany: async ({ where }: any) =>
      leads.filter((l) => l.campaignId === where.campaignId && l.organizationId === where.organizationId),
    createMany: async ({ data }: any) => void leads.push(...data),
  };
  return { leads, campaign, prisma: { campaign, lead, $transaction: async (run: any) => run({ campaign, lead }) } };
});

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: h.prisma,
}));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: "org-a", role: "ADMIN" };
    next();
  },
}));
vi.mock("../lib/campaignRun.js", () => ({ startable: () => ({}), startCampaignRun: vi.fn() }));
vi.mock("../lib/followUpRun.js", () => ({ dueFollowUps: vi.fn(), runFollowUps: vi.fn() }));
vi.mock("../lib/queue.js", () => ({ callQueue: {} }));

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(router);
const server = app.listen(0, "127.0.0.1");
afterAll(() => void server.close());
beforeEach(() => void (h.leads.length = 0));

async function importRows(rows: unknown[], campaignId = "camp-a") {
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/${campaignId}/import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ leads: rows }),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const stored = () => h.leads.map((l) => l.phone);

describe("POST /campaigns/:id/import", () => {
  it("saves the good rows and names the refused ones by row and reason only", async () => {
    const bad = [
      "415 555 0102 ext 5",
      "0014155550103",
      "+44 (0)20 7946 0958",
      "020 7946 0958",
      "415-555-0104 mobile",
      "+1415555",
      "",
    ];
    const res = await importRows([
      { phone: "(415) 555-0101", name: "Good" },
      ...bad.map((phone) => ({ phone })),
      { number: "+44 20 7946 0958" },
      null,
    ]);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      count: 2, running: false,
      refusedCount: 8,
      refused: [
        { row: 2, reason: PHONE_NOT_CALLABLE },
        { row: 3, reason: PHONE_NOT_CALLABLE },
        { row: 4, reason: PHONE_NOT_CALLABLE },
        { row: 5, reason: PHONE_PROBLEMS.no_country_code },
        { row: 6, reason: PHONE_PROBLEMS.not_a_number },
        { row: 7, reason: PHONE_PROBLEMS.wrong_length },
        { row: 8, reason: PHONE_PROBLEMS.empty },
        { row: 10, reason: PHONE_PROBLEMS.empty },
      ],
    });
    expect(stored()).toEqual(["4155550101", "+442079460958"]);
    expect(h.leads.every((l) => l.organizationId === "org-a")).toBe(true);
  });

  it("stores the same text as before for every way of writing it", async () => {
    const res = await importRows(
      [
        "4155550101", "1-415-555-0102", "+1 415 555 0103", "(+1) 415 555 0104",
        "+65 8823 0000", "+39 06 698 12345", "+7 495 123 45 67",
      ].map((phone) => ({ phone }))
    );
    expect(res.body.refused).toEqual([]);
    expect(stored()).toEqual([
      "4155550101", "4155550102", "4155550103", "4155550104",
      "+6588230000", "+390669812345", "+74951234567",
    ]);
  });

  it("a number in Florida that could be one in Singapore keeps its +1, or it could not be called (CAL-173)", async () => {
    await importRows([{ phone: "+1 656 234 5678" }]);
    expect(stored()).toEqual(["+16562345678"]);
    expect(parsePhone(stored()[0])).toMatchObject({ callable: true });
    expect((await importRows([{ phone: "65 6234 5678" }])).body.count).toBe(0);
  });

  it.each([["+1 415-555-0101", "4155550101"], ["(415) 555-0101", "+14155550101"], ["+44 20 7946 0958", "+44-2079-460958"]])(
    "skips %s when the campaign has it as %s (CAL-198)",
    async (typed, saved) => {
      h.leads.push({ campaignId: "camp-a", organizationId: "org-a", phone: saved });
      const res = await importRows([{ phone: typed }, { phone: "4155550199" }, { phone: "+1 415 555 0199" }]);
      expect(res.body.count).toBe(1);
      expect(stored()).toEqual([saved, "4155550199"]);
    }
  );

  it("takes a number that only another campaign has", async () => {
    h.leads.push({ campaignId: "camp-2", organizationId: "org-a", phone: "4155550101" });
    expect((await importRows([{ phone: "4155550101" }])).body.count).toBe(1);
  });

  it("takes a number sent as a JSON number, as before", async () => {
    await importRows([{ phone: 4155550101 }, { phone: { a: 1 } }]);
    expect(stored()).toEqual(["4155550101"]);
  });

  it("changes the campaign only if a lead was saved", async () => {
    h.campaign.updateMany.mockClear();
    await importRows([{ phone: "x" }]);
    expect(h.campaign.updateMany).not.toHaveBeenCalled();
    expect((await importRows([{ phone: "4155550101" }])).body.running).toBe(false);
    expect(h.campaign.updateMany).toHaveBeenCalledTimes(1);
  });

  it("leaves a running campaign running, and says that the new leads wait (CAL-184)", async () => {
    h.campaign.updateMany.mockClear();
    h.campaign.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await importRows([{ phone: "4155550101" }])).body).toMatchObject({ count: 1, running: true });
    expect(h.campaign.updateMany).toHaveBeenCalledWith({
      where: { id: "camp-a", organizationId: "org-a", status: { notIn: ["RUNNING", "CALLING"] } },
      data: { status: "READY" },
    });
  });

  it("lists the first 100 refused rows and counts them all", async () => {
    const res = await importRows(Array.from({ length: 130 }, () => ({ phone: "x" })));
    expect(res.body.refused).toHaveLength(100);
    expect(res.body.refused[99].row).toBe(100);
    expect(res.body).toMatchObject({ count: 0, refusedCount: 130 });
  });

  it("another organisation's campaign: 404, nothing stored", async () => {
    const res = await importRows([{ phone: "4155550101" }], "camp-b");
    expect(res.status).toBe(404);
    expect(stored()).toEqual([]);
  });

  it("random text: only callable numbers, stored as the old code stored them", async () => {
    // The formatter this route had before CAL-097.
    const old = (raw: string) => {
      let digits = raw.replace(/[^\d+]/g, "");
      if (digits.startsWith("+1")) digits = digits.slice(2);
      else if (digits.startsWith("1") && digits.length === 11) digits = digits.slice(1);
      return digits;
    };
    let seed = 97;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const starts = ["", "+", "+1", "1", "+44 ", "(", "(+1) ", "00", "011 "];
    const chars = "0123456789012345678901234567890123456789 -.()/+x#a";
    const texts = Array.from(
      { length: 8000 },
      () => starts[random(starts.length)] + Array.from({ length: 6 + random(10) }, () => chars[random(chars.length)]).join("")
    );

    const res = await importRows(texts.map((phone) => ({ phone })));

    const accepted = texts.filter((t) => {
      const p = parsePhone(t);
      return !("problem" in p) && p.callable;
    });
    expect(accepted.length).toBeGreaterThan(200);
    expect(res.body.refusedCount).toBe(texts.length - accepted.length);
    expect(stored()).toEqual([...new Set(accepted.map(old))]);
  });
});

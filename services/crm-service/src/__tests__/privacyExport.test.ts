/**
 * CAL-070 — the data export is read and sent a page at a time, only for the
 * caller's organisation, and a failure halfway is a broken download rather than
 * a file that looks complete. Real router and login check; the database is faked.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

type Row = Record<string, unknown> & { id: string };
type Args = {
  where: { organizationId?: string; lead?: { organizationId: string }; id: { gt: string } };
  take: number;
  _includeDeleted?: boolean;
};

const h = vi.hoisted(() => {
  /** The organisation a query is limited to, directly or through one relation. */
  const orgOf = (where: Args["where"]): string | undefined =>
    where.organizationId ??
    Object.values(where).map((v) => (v as { organizationId?: string }).organizationId).find(Boolean);
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  const MODELS = [
    "user", "teamInvitation", "contact", "lead", "deal", "task", "note", "campaign", "callLog", "emailLog", "contactAttempt", "blacklist",
  ];
  // Those of SOURCES, added by the test below the imports.
  const rows: Record<string, Row[]> = {};
  const queries: { model: string; args: Args }[] = [];
  const state = { failOn: null as null | { model: string; query: number }, role: "ADMIN", headFails: false, erased: false };
  const audit = vi.fn(async () => undefined);
  const prisma: Record<string, unknown> = {
    organization: {
      findUnique: async () => {
        if (state.headFails) throw new Error("PRIVATE-TEXT");
        return { id: "org-a", name: "Acme", zapierTriggerToken: "PRIVATE-TOKEN" };
      },
    },
    subscription: { findUnique: async () => null },
    usageRecord: { findMany: async () => [{ id: "usage-1" }] },
    auditLog: { create: audit, findFirst: async () => (state.erased ? { id: "audit-1" } : null) },
  };
  const addModel = (model: string) => {
    prisma[model] = {
      findMany: async (args: Args) => {
        queries.push({ model, args });
        const nth = queries.filter((q) => q.model === model).length;
        if (state.failOn?.model === model && state.failOn.query === nth) throw new Error("PRIVATE-TEXT");
        const org = orgOf(args.where);
        return (rows[model] ?? [])
          .filter((r) => r.org === org && r.id > args.where.id.gt)
          .slice(0, args.take);
      },
    };
  };
  MODELS.forEach(addModel);
  prisma.user = {
    ...(prisma.user as object),
    findUnique: async () => ({
      tokenVersion: 0,
      organizationId: "org-a",
      role: state.role,
      emailVerified: true,
      organization: { status: "ACTIVE", gdprDeletedAt: null },
    }),
  };
  return { orgOf, MODELS, addModel, rows, queries, state, audit, prisma };
});

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: h.prisma,
  rawPrisma: {},
}));

import router from "../routes/privacy.js";
import { EXPORT_LARGE_PAGE_SIZE, EXPORT_PAGE_SIZE, SOURCES, endExport, startExport } from "../services/orgExport.js";

for (const { model } of Object.values(SOURCES)) {
  h.MODELS.push(model);
  h.addModel(model);
}
const SIZES = new Map(Object.values(SOURCES).map((s) => [s.model, s.size]));
SIZES.set("callLog", EXPORT_LARGE_PAGE_SIZE);

let server: Server;
let url = "";
const logged = vi.spyOn(console, "error");

beforeAll(async () => {
  const app = express();
  app.use("/api/privacy", router);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/privacy/export`;
});
afterAll(() => {
  server.close();
  vi.restoreAllMocks();
});
beforeEach(() => {
  for (const model of h.MODELS) h.rows[model] = [];
  h.queries.length = 0;
  Object.assign(h.state, { failOn: null, role: "ADMIN", headFails: false, erased: false });
  h.audit.mockClear();
  logged.mockReset().mockImplementation(() => undefined);
});

const make = (n: number, org = "org-a", extra: Record<string, unknown> = {}): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${org}-${String(i).padStart(6, "0")}`, org, ...extra }));

const get = (query = "", signal?: AbortSignal) =>
  fetch(url + query, {
    signal,
    headers: {
      "x-organization-id": "org-b",
      authorization: `Bearer ${jwt.sign(
        { userId: "user-a", organizationId: "org-a", role: h.state.role, tokenVersion: 0 },
        process.env.NEXTAUTH_SECRET!
      )}`,
    },
  });

describe("GET /export", () => {
  it.each([0, 1, EXPORT_PAGE_SIZE, EXPORT_PAGE_SIZE * 2 + 7])(
    "returns every row once with %i of each, never reading more than a page",
    async (n) => {
      for (const model of h.MODELS) h.rows[model] = make(n);

      const res = await get();
      const body = (await res.json()) as Record<string, { items: Row[]; _count: number }>;

      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toContain("attachment");
      const names = [
        "users", "invitations", "contacts", "leads", "deals", "tasks", "notes", "campaigns", "callLogs", "emailLogs", "contactAttempts", "blacklist",
        ...Object.keys(SOURCES),
      ];
      for (const name of names) {
        expect(body[name].items.map((r) => r.id), name).toEqual(make(n).map((r) => r.id));
        expect(body[name], name).toMatchObject({ _entity: name, _count: n });
      }
      expect(body.organization).toEqual({ id: "org-a", name: "Acme" });
      expect(body.usage).toEqual([{ id: "usage-1" }]);
      for (const { model, args } of h.queries) {
        expect(args.take, model).toBe(SIZES.get(model) ?? EXPORT_PAGE_SIZE);
      }
      expect(h.audit).toHaveBeenCalledTimes(1);
    }
  );

  it("reads only the token's organisation, whatever the request names", async () => {
    for (const model of h.MODELS) h.rows[model] = [...make(3, "org-a"), ...make(3, "org-b")];

    const text = await (await get("?organizationId=org-b")).text();

    expect(text).toContain("org-a-000000");
    expect(text).not.toContain("org-b");
    for (const { model, args } of h.queries) {
      expect(h.orgOf(args.where), model).toBe("org-a");
    }
  });

  it("includes soft-deleted rows of every model that has them", async () => {
    await (await get()).text();
    const without = h.queries.filter((q) => !q.args._includeDeleted).map((q) => q.model);
    // The others aren't hidden by the shared client, so they come without asking.
    const others = Object.values(SOURCES).map((s) => s.model);
    expect(without.filter((m) => !others.includes(m)).sort()).toEqual(["contactAttempt", "emailLog", "teamInvitation"]);
  });

  it("asks for a call's columns without what it cost us (CAL-232)", async () => {
    await (await get()).text();
    const { select } = h.queries.find((q) => q.model === "callLog")!.args as unknown as { select: Record<string, boolean> };
    expect(select).toMatchObject({ id: true, transcript: true, summary: true, duration: true });
    expect(Object.keys(select).join()).not.toMatch(/cost|token/i);
  });

  it("leaves out our own note in an outreach call's summary (CAL-280)", async () => {
    h.rows.callLog = make(1, "org-a", { summary: "__outreach_recipient__:r1\nprompt: x" });
    const body = (await (await get()).json()) as { callLogs: { items: { summary: string | null }[] } };
    expect(body.callLogs.items.map((c) => c.summary)).toEqual([null]);
  });

  it("shows a spending limit only if the customer has one of their own, also 0 (CAL-315)", async () => {
    h.rows.spendCap = make(1, "org-a", { dailyCapCents: -1, monthlyCapCents: 0 });
    const body = (await (await get()).json()) as { spendLimits: { items: Row[] } };
    expect(body.spendLimits.items).toMatchObject([{ dailyCapCents: null, monthlyCapCents: 0 }]);
  });

  it("holds whole transcripts", async () => {
    h.rows.callLog = make(1, "org-a", { transcript: "x".repeat(20_000) });
    const body = (await (await get()).json()) as { callLogs: { items: { transcript: string }[] } };
    expect(body.callLogs.items[0].transcript).toHaveLength(20_000);
  });

  it("leaves out every field that is hidden, and the Zapier token", async () => {
    for (const { model, hide = [] } of Object.values(SOURCES)) {
      h.rows[model] = make(1, "org-a", { ...Object.fromEntries(hide.map((f) => [f, "PRIVATE-FIELD"])), shown: `${model}-shown` });
    }
    const text = await (await get()).text();
    expect(text).not.toMatch(/PRIVATE/);
    for (const { model } of Object.values(SOURCES)) expect(text).toContain(`${model}-shown`);
  });

  it("breaks the download when a later page fails, and logs no error text", async () => {
    h.rows.lead = make(EXPORT_PAGE_SIZE + 1);
    h.state.failOn = { model: "lead", query: 2 };

    const res = await get();

    await expect(res.text()).rejects.toThrow();
    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    expect(JSON.stringify(logged.mock.calls)).not.toContain("PRIVATE-TEXT");
  });

  it("breaks the download when the organisation is erased meanwhile", async () => {
    h.state.erased = true;
    await expect((await get()).text()).rejects.toThrow();
  });

  it("reads designed emails a few at a time", () => {
    for (const name of ["emailTemplates", "emailCampaigns", "emailAutomations", "coldSequenceSteps", "outreachSteps"]) {
      expect(SOURCES[name].size, name).toBe(5);
    }
  });

  it("answers 500 when it fails before the file has started", async () => {
    h.state.headFails = true;
    const res = await get();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "GDPR export failed" });
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("stops reading when the download is cancelled", async () => {
    // Far more than the sockets can hold.
    h.rows.contact = make(EXPORT_PAGE_SIZE * 200, "org-a", { note: "y".repeat(2_000) });
    const cancel = new AbortController();
    const res = await get("", cancel.signal);
    await res.body!.getReader().read();
    cancel.abort();

    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    const read = h.queries.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(h.queries.length).toBe(read);
    expect(read).toBeLessThan(200);
  });

  it("runs one at a time in the whole process", async () => {
    startExport("org-a");
    expect((await get()).status).toBe(429);
    expect(h.queries).toEqual([]);
    endExport("org-a");

    expect(startExport("org-1")).toBe(true);
    expect(startExport("org-2")).toBe(false);
    expect((await get()).status).toBe(429);
    endExport("org-1");
    expect((await get()).status).toBe(200);
  });

  it.each([
    ["finished", async () => void (await (await get()).text())],
    ["failed before it started", async () => { h.state.headFails = true; await get(); }],
    [
      "failed halfway",
      async () => {
        h.state.failOn = { model: "lead", query: 1 };
        await (await get()).text().catch(() => undefined);
      },
    ],
  ])("an export that %s makes room for the next", async (_name, first) => {
    await first();
    Object.assign(h.state, { failOn: null, headFails: false });
    await vi.waitFor(async () => expect((await get()).status).toBe(200));
  });

  it("refuses anyone but an admin", async () => {
    h.state.role = "MEMBER";
    expect((await get()).status).toBe(403);
    expect(h.queries).toEqual([]);
  });
});

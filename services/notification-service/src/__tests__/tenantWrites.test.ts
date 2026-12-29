/**
 * CAL-103: organisation A uses organisation B's IDs in notification-service.
 * Real routers and workers; Prisma is the shared two-organisation fake.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

const h = vi.hoisted(() => ({
  db: null as unknown,
  queued: [] as { name: string; data: { emails?: string[] } }[],
  classification: "INTERESTED",
}));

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
  call(router: Router, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
}

vi.mock("@callora/shared", async () => {
  const helper = await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb");
  const db = helper.createTenantDb();
  h.db = db;
  return {
    customerAudit: (await vi.importActual<{ customerAudit: unknown }>("../../../../shared/src/customerAudit")).customerAudit,
    // Switching an automation is one transaction; the shared fake has none.
    prisma: new Proxy(db.prisma as Record<string, unknown>, {
      get: (target, model: string) =>
        model === "$transaction" ? (work: (tx: unknown) => unknown) => work(target) : target[model],
    }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    isOrgClosed: async () => false,
    isOrgBlocked: async () => false,
    meterAndCharge: async () => undefined,
    QuotaExceededError: class extends Error {},
  };
});
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: "user-a", organizationId: "org-a", email: "a@a.test", role: "ADMIN" };
    next();
  },
}));
vi.mock("../middleware/orgRateLimit.js", () => ({
  orgRateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
// Campaigns are off (CAL-126); these tests are about the handlers behind that.
vi.mock("../middleware/campaignsUnavailable.js", () => ({
  campaignsUnavailable: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
// Marketing email is off (CAL-037); these tests are about the code behind the switches.
vi.mock("../lib/marketingSwitches.js", () => ({
  EMAIL_CAMPAIGNS_ENABLED: true,
  EMAIL_AUTOMATIONS_ENABLED: true,
}));
vi.mock("../lib/queue.js", () => {
  const queue = { add: async () => undefined };
  return { emailCampaignQueue: queue, emailAutomationQueue: queue, coldSendQueue: queue, coldReplyQueue: queue };
});
vi.mock("../lib/email.js", () => ({
  sendEmail: async () => undefined,
  isSuppressed: async () => ({ suppressed: false }),
}));
vi.mock("../lib/coldEmailAi.js", () => ({
  classifyReply: async () => ({ classification: h.classification, summary: "keen" }),
}));

import coldRouter from "../routes/coldEmailSequences.js";
import outreachRouter from "../routes/outreachSequences.js";
import marketingRouter from "../routes/emailMarketing.js";
import { senderRouter } from "../routes/coldEmailDomains.js";
import { coldReplyClassify } from "../workers/coldReplyWorker.js";

const call: Helper["call"] = async (...args) =>
  (await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb")).call(...args);
const db = h.db as Db;

beforeEach(() => {
  db.reset();
  for (const [org, o] of [["org-a", "a"], ["org-b", "b"]]) {
    db.seed("contact", { id: `contact-${o}`, organizationId: org, email: `c@${o}.test` });
    db.seed("lead", { id: `lead-${o}`, organizationId: org });
    for (const kind of ["coldSequence", "outreachSequence"]) {
      db.seed(kind, { id: `${kind}-${o}`, organizationId: org, status: "DRAFT", deletedAt: null });
    }
    db.seed("coldSequenceStep", { id: `coldStep-${o}`, sequenceId: `coldSequence-${o}`, order: 0, bodyTemplate: `body ${o}` });
    db.seed("outreachStep", { id: `outStep-${o}`, sequenceId: `outreachSequence-${o}`, order: 0, callPrompt: `prompt ${o}` });
    db.seed("coldEmailDomain", { id: `domain-${o}`, organizationId: org });
    db.seed("coldEmailSender", { id: `sender-${o}`, domainId: `domain-${o}`, fromName: o });
    db.seed("emailRecipientList", { id: `list-${o}`, organizationId: org, name: `list ${o}` });
    db.seed("emailRecipientListMember", { id: `member-${o}`, listId: `list-${o}`, email: `member@${o}.test`, unsubscribedAt: null });
    db.seed("emailTemplate", { id: `template-${o}`, organizationId: org });
    db.seed("emailAutomation", { id: `automation-${o}`, organizationId: org, sequence: [], deletedAt: null });
  }
  db.seed("emailCampaign", { id: "campaign-a", organizationId: "org-a", status: "DRAFT", fromName: "A", fromEmail: "news@verified-a.test" });
  db.seed("coldEmailDomain", { id: "verified-a", organizationId: "org-a", domain: "verified-a.test", status: "ACTIVE", spfVerified: true, dkimVerified: true, dmarcVerified: true });
  db.seed("emailCampaignList", { campaignId: "campaign-a", listId: "list-a" });
});

/** B's ID answers exactly like one that doesn't exist, and B's table is untouched. */
async function refused(
  router: Router,
  method: string,
  path: (id: string) => string,
  body: (id: string) => unknown,
  foreign: string,
  table: string,
): Promise<void> {
  const before = db.rows(table);
  const theirs = await call(router, method, path(foreign), body(foreign));
  const missing = await call(router, method, path("nope"), body("nope"));
  expect(theirs.status).toBe(404);
  expect(theirs).toEqual(missing);
  expect(db.rows(table)).toEqual(before);
}

describe.each([
  ["cold", coldRouter, "coldSequence", "coldSequenceStep", "coldStep", "bodyTemplate"],
  ["outreach", outreachRouter, "outreachSequence", "outreachStep", "outStep", "callPrompt"],
])("%s sequence steps", (_name, router, sequence, table, step, field) => {
  const path = (id: string) => `/${sequence}-a/steps/${id}`;
  const change = () => ({ [field]: "changed" });

  it("PATCH refuses another organisation's step", async () => {
    await refused(router, "PATCH", path, change, `${step}-b`, table);
  });

  it("PATCH changes the caller's own step and returns it", async () => {
    const res = await call(router, "PATCH", path(`${step}-a`), change());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: `${step}-a`, [field]: "changed" });
    expect(db.row(table, `${step}-a`)?.[field]).toBe("changed");
  });

  it("PATCH refuses a step of another sequence of the caller's", async () => {
    db.seed(sequence, { id: "second", organizationId: "org-a", status: "RUNNING", deletedAt: null });
    db.seed(table, { id: "running-step", sequenceId: "second" });
    await refused(router, "PATCH", path, change, "running-step", table);
  });

  it("DELETE refuses another organisation's step", async () => {
    await refused(router, "DELETE", path, () => undefined, `${step}-b`, table);
  });

  it("DELETE removes the caller's own step", async () => {
    expect((await call(router, "DELETE", path(`${step}-a`))).status).toBe(204);
    expect(db.row(table, `${step}-a`)).toBeUndefined();
  });
});

// Its bounces and complaints still count (CAL-149).
it.each([["SENT", 409], ["SKIPPED", 204]])("a cold step with an email that is %s: DELETE answers %i", async (status, answer) => {
  db.seed("coldSend", { id: "send", stepId: "coldStep-a", status });
  expect((await call(coldRouter, "DELETE", "/coldSequence-a/steps/coldStep-a")).status).toBe(answer);
  expect(db.row("coldSequenceStep", "coldStep-a") === undefined).toBe(answer === 204);
});

describe.each([
  ["cold", coldRouter, "coldSequence", "coldRecipient", "emails"],
  ["outreach", outreachRouter, "outreachSequence", "outreachRecipient", "recipients"],
])("%s recipients", (_name, router, sequence, table, key) => {
  const path = () => `/${sequence}-a/recipients`;
  const body = (link: Row) => ({ [key]: [{ email: "x@y.test", ...link }] });

  it.each(["contactId", "leadId"])("refuses another organisation's %s", async (field) => {
    const foreign = `${field.replace("Id", "")}-b`;
    await refused(router, "POST", path, (id) => body({ [field]: id }), foreign, table);
  });

  it("saves the caller's own contact and lead", async () => {
    const res = await call(router, "POST", path(), body({ contactId: "contact-a", leadId: "lead-a" }));
    expect(res.status).toBe(200);
    expect(db.rows(table)).toMatchObject([{ contactId: "contact-a", leadId: "lead-a" }]);
  });

  it("still takes recipients without links", async () => {
    expect((await call(router, "POST", path(), body({}))).status).toBe(200);
    expect(db.rows(table)).toHaveLength(1);
  });
});

describe("email campaign lists", () => {
  const path = () => "/campaigns/campaign-a";
  const links = () => db.rows("emailCampaignList").map((r) => r.listId);
  const storeForeignLink = () => db.seed("emailCampaignList", { campaignId: "campaign-a", listId: "list-b" });

  it("PATCH refuses another organisation's list", async () => {
    await refused(marketingRouter, "PATCH", path, (id) => ({ listIds: ["list-a", id] }), "list-b", "emailCampaignList");
  });

  it("PATCH takes the caller's own lists", async () => {
    db.seed("emailRecipientList", { id: "list-a2", organizationId: "org-a" });
    expect((await call(marketingRouter, "PATCH", path(), { listIds: ["list-a2"] })).status).toBe(200);
    expect(links()).toEqual(["list-a2"]);
  });

  it("GET doesn't show a stored link to another organisation's list", async () => {
    storeForeignLink();
    const res = await call(marketingRouter, "GET", path());
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain("list-b");
    expect(JSON.stringify(res.body)).toContain("list-a");
  });

  it("send neither counts nor queues another organisation's members", async () => {
    storeForeignLink();
    const res = await call(marketingRouter, "POST", `${path()}/send`);
    expect(res.body).toMatchObject({ totalRecipients: 1 });
  });

  it("send finds no list when the only link is foreign", async () => {
    await call(marketingRouter, "PATCH", path(), { listIds: [] });
    storeForeignLink();
    const res = await call(marketingRouter, "POST", `${path()}/send`);
    expect(res).toEqual({ status: 400, body: { error: "no_lists" } });
  });
});

describe("automation templates", () => {
  const steps = (templateId: string) => ({ sequence: [{ kind: "SEND_EMAIL", templateId }] });
  const create = (templateId: string) => ({ name: "n", trigger: "DEAL_WON", ...steps(templateId) });

  it("POST refuses another organisation's template", async () => {
    await refused(marketingRouter, "POST", () => "/automations", create, "template-b", "emailAutomation");
  });

  it("PATCH refuses another organisation's template", async () => {
    await refused(marketingRouter, "PATCH", () => "/automations/automation-a", steps, "template-b", "emailAutomation");
  });

  it("POST and PATCH take the caller's own template", async () => {
    expect((await call(marketingRouter, "POST", "/automations", create("template-a"))).status).toBe(201);
    const res = await call(marketingRouter, "PATCH", "/automations/automation-a", steps("template-a"));
    expect(res.status).toBe(200);
  });
});

describe("cold senders", () => {
  it.each(["PATCH", "DELETE"])("%s refuses another organisation's sender", async (method) => {
    await refused(senderRouter, method, (id) => `/${id}`, () => ({ fromName: "x" }), "sender-b", "coldEmailSender");
  });

  it("PATCH and DELETE work on the caller's own sender", async () => {
    expect((await call(senderRouter, "PATCH", "/sender-a", { fromName: "x" })).status).toBe(200);
    expect(db.row("coldEmailSender", "sender-a")?.fromName).toBe("x");
    expect((await call(senderRouter, "DELETE", "/sender-a")).status).toBe(204);
    expect(db.row("coldEmailSender", "sender-a")).toBeUndefined();
  });
});

describe("cold reply worker, links already stored", () => {
  async function reply(o: string): Promise<void> {
    db.seed("coldRecipient", {
      id: "recipient", organizationId: "org-a", email: "p@p.test", contactId: `contact-${o}`, leadId: `lead-${o}`,
    });
    db.seed("coldReply", {
      id: "reply", organizationId: "org-a", recipientId: "recipient", sequenceId: "coldSequence-a",
      fromEmail: "p@p.test", bodyText: "yes", handled: false,
    });
    await coldReplyClassify({ data: { replyId: "reply" } } as never);
  }

  it("ignores another organisation's contact and lead", async () => {
    await reply("b");
    const [task] = db.rows("task");
    const [deal] = db.rows("deal");
    expect(task.leadId).toBeNull();
    expect([task.contactId, deal.contactId]).not.toContain("contact-b");
  });

  it("uses the organisation's own", async () => {
    await reply("a");
    expect(db.rows("task")).toMatchObject([{ contactId: "contact-a", leadId: "lead-a" }]);
    expect(db.rows("deal")).toMatchObject([{ contactId: "contact-a" }]);
  });
});

/**
 * CAL-019 — cold-email unsubscribe links and tracking hashes.
 *
 * Unsubscribe links in cold emails must verify at the public unsubscribe endpoint
 * (a CASL / CAN-SPAM requirement). They used to be signed with COLD_EMAIL_TRACK_SECRET
 * when set, while the endpoint verifies with NEXTAUTH_SECRET — so every link broke as
 * soon as the documented production setting was applied. Secrets also had public
 * hard-coded fallbacks, letting anyone forge tracking/unsubscribe URLs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { fakeDb } from "./helpers/fakePrisma.js";
import { renderColdEmail, signTrackingHash, verifyTrackingHash, type RenderArgs } from "../lib/coldEmailRender.js";
import emailComplianceRouter from "../routes/emailCompliance.js";
import trackingRouter from "../routes/coldEmailTracking.js";

const reportError = vi.hoisted(() => vi.fn());
vi.mock("@callora/shared", async () => ({ ...(await vi.importActual<object>("@callora/shared")), prisma: (await import("./helpers/fakePrisma.js")).fakeDb.client, reportError }));

const app = express();
app.use(express.json());
app.use("/api/email", emailComplianceRouter);
app.use("/api/cold-email/track", trackingRouter);

async function post(path: string): Promise<number> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end();
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const ARGS: RenderArgs = {
  sendId: "send-1",
  recipientId: "rcpt-1",
  recipientEmail: "Prospect@Example.test",
  organizationId: "org-1",
  fromName: "Acme",
  signatureHtml: null,
  subjectTemplate: "Hi {{email}}",
  bodyTemplate: '<p>Hello</p><a href="https://acme.test/offer">Offer</a>',
  textBodyTemplate: null,
  vars: {},
  isFirstStep: false,
};

function unsubTokenFrom(html: string): string {
  const m = html.match(/\/api\/email\/unsubscribe\?t=([^"&]+)/);
  if (!m) throw new Error("no unsubscribe link in rendered email");
  return decodeURIComponent(m[1]);
}

const suppressed = () =>
  fakeDb.rows("emailSuppression").map((r) => [r.email, r.organizationId, r.reason, r.source]);

const saved = { ...process.env };
beforeEach(() => {
  fakeDb.reset();
  reportError.mockClear();
  process.env.NEXTAUTH_SECRET = "nextauth-test-secret";
  process.env.COLD_EMAIL_TRACK_SECRET = "a-different-tracking-secret";
});
afterEach(() => {
  process.env = { ...saved };
});

describe("cold-email unsubscribe links", () => {
  it("verify at the unsubscribe endpoint even when COLD_EMAIL_TRACK_SECRET is set (as prod docs require)", async () => {
    const { html, headers } = renderColdEmail(ARGS);
    const token = unsubTokenFrom(html);

    expect(headers["List-Unsubscribe"]).toContain(encodeURIComponent(token));
    const status = await post(`/api/email/unsubscribe?t=${encodeURIComponent(token)}`);

    expect(status).toBe(204);
    expect(suppressed()).toEqual([["prospect@example.test", "org-1", "UNSUBSCRIBED", "ONE_CLICK"]]);
  });

  it("also verify when only NEXTAUTH_SECRET is set", async () => {
    delete process.env.COLD_EMAIL_TRACK_SECRET;
    const token = unsubTokenFrom(renderColdEmail(ARGS).html);
    expect(await post(`/api/email/unsubscribe?t=${encodeURIComponent(token)}`)).toBe(204);
  });

  it.each(["fallback_track_secret", "fallback_secret", "a-different-tracking-secret"])(
    'rejects a token signed with "%s"',
    async (key) => {
      const forged = jwt.sign({ recipient: "victim@example.test", orgId: "org-1" }, key);
      expect(await post(`/api/email/unsubscribe?t=${encodeURIComponent(forged)}`)).toBe(400);
      expect(suppressed()).toEqual([]);
    }
  );

  it("refuses to render an email in production without a public address for the link", () => {
    process.env.NODE_ENV = "production";
    delete process.env.PUBLIC_GATEWAY_URL;
    delete process.env.APP_URL;
    expect(() => renderColdEmail(ARGS)).toThrow(/not configured/);
    process.env.APP_URL = "https://app.example";
    expect(() => renderColdEmail(ARGS)).not.toThrow();
  });

  it("refuses to render an email when no signing secret is configured (no forgeable links go out)", () => {
    delete process.env.NEXTAUTH_SECRET;
    delete process.env.COLD_EMAIL_TRACK_SECRET;
    expect(() => renderColdEmail(ARGS)).toThrow(/not configured/);
  });
});

describe("an unsubscribe is saved (CAL-206)", () => {
  const link = (orgId: string | null = "org-1") =>
    `/api/email/unsubscribe?t=${encodeURIComponent(jwt.sign({ recipient: "Prospect@Example.test", orgId }, "nextauth-test-secret"))}`;
  const click = async (path: string) => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { redirect: "manual" });
      return res.headers.get("location")?.replace(/^https?:\/\/[^/]+/, "");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  };

  it("when the organisation has been deleted: for everybody", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fakeDb.failOnce("emailSuppression", "create", Object.assign(new Error("fk"), { code: "P2003" }));
    expect(await post(link())).toBe(204);
    expect(suppressed()).toEqual([["prospect@example.test", null, "UNSUBSCRIBED", "ONE_CLICK"]]);
  });

  it("when the link names no organisation", async () => {
    expect(await post(link(null))).toBe(204);
    expect(suppressed()).toEqual([["prospect@example.test", null, "UNSUBSCRIBED", "ONE_CLICK"]]);
  });

  it("twice is once, and a complaint stays a complaint", async () => {
    await post(link());
    await post(link());
    expect(suppressed()).toHaveLength(1);
    fakeDb.reset();
    fakeDb.seed("emailSuppression", { email: "prospect@example.test", organizationId: "org-1", reason: "COMPLAINED", source: "RESEND" });
    expect(await post(link())).toBe(204);
    expect(suppressed()).toEqual([["prospect@example.test", "org-1", "COMPLAINED", "RESEND"]]);
  });

  it("the browser is told whether it worked, and a failure is reported", async () => {
    expect(await click(link())).toBe("/unsubscribe/success");
    expect(await click("/api/email/unsubscribe?t=x")).toBe("/unsubscribe/error");
    expect(reportError).not.toHaveBeenCalled();
    for (const act of [click, post]) {
      fakeDb.failOnce("emailSuppression", "findFirst", new Error("database away"));
      expect(await act(link())).toBe(act === click ? "/unsubscribe/error" : 500);
    }
    expect(reportError).toHaveBeenCalledTimes(2);
  });
});

describe("tracking hashes", () => {
  it("round-trip with the configured secret", () => {
    const hash = signTrackingHash("send-42");
    expect(verifyTrackingHash("send-42", hash)).toBe(true);
    expect(verifyTrackingHash("send-43", hash)).toBe(false);
  });

  it("are not computable with the old public fallback key", async () => {
    const crypto = await import("node:crypto");
    const forged = crypto.createHmac("sha256", "fallback_track_secret").update("send-42").digest("hex").slice(0, 16);
    expect(verifyTrackingHash("send-42", forged)).toBe(false);
  });

  it("fail closed (reject everything) when no secret is configured", () => {
    const hash = signTrackingHash("send-42");
    delete process.env.NEXTAUTH_SECRET;
    delete process.env.COLD_EMAIL_TRACK_SECRET;
    expect(verifyTrackingHash("send-42", hash)).toBe(false);
  });
});

describe("click links (CAL-057)", () => {
  const linksIn = (bodyTemplate: string, vars = {}, sendId = "send-1") =>
    [...renderColdEmail({ ...ARGS, sendId, bodyTemplate, vars }).html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
  const link = (target: string, sendId?: string) => new URL(linksIn(`<a href="${target}">x</a>`, {}, sendId)[0]);
  async function open(url: URL) {
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${url.pathname}${url.search}`, { redirect: "manual" });
      return [res.status, res.headers.get("location")];
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }
  beforeEach(() => {
    fakeDb.seed("coldSend", { id: "send-1", sequenceId: "s", recipientId: "r", status: "SENT", clickedAt: null, clickCount: 0 });
    fakeDb.seed("coldSequence", { id: "s", totalClicked: 0, stopOnClick: true });
    fakeDb.seed("coldRecipient", { id: "r", status: "ACTIVE", nextSendAt: new Date() });
  });

  it("leads to the customer's page and is counted", async () => {
    expect(await open(link("https://acme.test/offer"))).toEqual([302, "https://acme.test/offer"]);
    expect(fakeDb.rows("coldSend")[0]).toMatchObject({ clickCount: 1, status: "CLICKED" });
    expect(fakeDb.rows("coldRecipient")[0]).toMatchObject({ status: "REPLIED", nextSendAt: null });
    await open(link("https://acme.test/offer"));
    expect(fakeDb.rows("coldSend")[0].clickCount).toBe(2);
    expect(fakeDb.rows("coldSequence")[0].totalClicked).toBe(1);
  });

  it.each([
    ["SENT", "UNSUBSCRIBED"],
    ["CLICKED", "UNSUBSCRIBED"],
    ["BOUNCED", "BOUNCED"],
    ["COMPLAINED", "COMPLAINED"],
  ])("the unsubscribe link of a campaign email that is %s leaves it %s, and counts once", async (before, after) => {
    fakeDb.seed("emailSend", { id: "m1", campaignId: "c", status: before, unsubscribedAt: null }, { id: "m2", campaignId: "c", status: "SENT", unsubscribedAt: null });
    fakeDb.seed("emailCampaign", { id: "c", totalUnsubscribed: 0 });
    fakeDb.seed("emailLog", { id: "l1", status: before }, { id: "l2", status: "SENT" });
    const token = jwt.sign({ recipient: "p@example.test", orgId: "org-1", sendId: "m1", emailLogId: "l1" }, process.env.NEXTAUTH_SECRET!);
    for (let i = 0; i < 2; i++) expect(await post(`/api/email/unsubscribe?t=${token}`)).toBe(204);
    expect(fakeDb.rows("emailSend").map((r) => r.status)).toEqual([after, "SENT"]);
    expect(fakeDb.rows("emailLog").map((r) => r.status)).toEqual([after, "SENT"]);
    expect(fakeDb.rows("emailSend")[0].unsubscribedAt).toBeInstanceOf(Date);
    expect(fakeDb.rows("emailCampaign")[0].totalUnsubscribed).toBe(1);
    expect(suppressed()).toEqual([["p@example.test", "org-1", "UNSUBSCRIBED", "ONE_CLICK"]]);
  });

  it("an open is counted every time, dated once, and changes only its own email", async () => {
    fakeDb.seed("coldSend", { id: "send-2", sequenceId: "s", status: "SENT", openCount: 0 });
    await fakeDb.client.coldSend.updateMany({ where: { id: "send-1" }, data: { openCount: 0, openedAt: null } });
    await fakeDb.client.coldSequence.updateMany({ where: { id: "s" }, data: { totalOpened: 0 } });
    const pixel = new URL(`http://x/api/cold-email/track/open/send-1/${signTrackingHash("send-1")}.gif`);
    for (let i = 0; i < 2; i++) expect(await open(pixel)).toEqual([200, null]);
    await vi.waitFor(() => expect(fakeDb.rows("coldSend")[0]).toMatchObject({ openCount: 2, status: "OPENED", openedAt: expect.any(Date) }));
    expect(fakeDb.rows("coldSequence")[0].totalOpened).toBe(1);
    expect(fakeDb.rows("coldSend")[1]).toMatchObject({ openCount: 0, status: "SENT" });
    expect(await open(new URL("http://x/api/cold-email/track/open/send-2/forged.gif"))).toEqual([200, null]);
    expect(fakeDb.rows("coldSend")[1].openCount).toBe(0);
  });

  it.each(["UNSUBSCRIBED", "BOUNCED", "COMPLETED"])("a click doesn't change someone who is %s (CAL-044)", async (status) => {
    await fakeDb.client.coldRecipient.updateMany({ where: { id: "r" }, data: { status, nextSendAt: null } });
    await fakeDb.client.coldSend.updateMany({ where: { id: "send-1" }, data: { status: "COMPLAINED" } });
    await open(link("https://acme.test/offer"));
    expect(fakeDb.rows("coldRecipient")[0].status).toBe(status);
    expect(fakeDb.rows("coldSend")[0]).toMatchObject({ clickCount: 1, status: "COMPLAINED" });
  });

  it.each([
    ["&amp; in the address", "https://acme.test/?a=1&amp;b=2", "https://acme.test/?a=1&b=2"],
    ["a plain &", "https://acme.test/?a=1&b=2", "https://acme.test/?a=1&b=2"],
    ["an escaped &amp;", "https://acme.test/?a=&amp;amp;", "https://acme.test/?a=&amp;"],
    ["other spellings of &amp;", "https://acme.test/?a=1&#38;b=2&#x26;c=3&AMP;d=4&#038;e=5", "https://acme.test/?a=1&b=2&c=3&d=4&e=5"],
    ["quote marks", "https://acme.test/?a=&quot;x&quot;&amp;b=&#39;y&#39;", "https://acme.test/?a=%22x%22&b='y'"],
    ["a line break inside", "https://acme.test/\noffer", "https://acme.test/offer"],
    ["spaces around it", " https://acme.test/ ", "https://acme.test/"],
  ])("%s: the page a browser would open", async (_what, written, opened) => {
    expect(await open(link(written))).toEqual([302, opened]);
  });

  it("a merge value in the address", async () => {
    const [url] = linksIn('<a href="https://acme.test/?n={{name}}">x</a>', { name: "A&B" });
    expect(await open(new URL(url))).toEqual([302, "https://acme.test/?n=A&B"]);
  });

  it("another target, another email or the open's hash: 404, not counted", async () => {
    const good = link("https://acme.test/offer");
    const changed = (change: (url: URL) => void) => {
      const url = new URL(good);
      change(url);
      return url;
    };
    const bad = [
      changed((u) => u.searchParams.set("u", "https://other.test/")),
      changed((u) => u.searchParams.append("u", "https://other.test/")),
      changed((u) => u.searchParams.delete("u")),
      changed((u) => (u.pathname = u.pathname.replace("send-1", "send-2"))),
      changed((u) => (u.pathname = u.pathname.replace(/[^/]+$/, signTrackingHash("send-1")))),
    ];
    for (const url of bad) expect(await open(url)).toEqual([404, null]);
    expect(fakeDb.rows("coldSend")[0].clickCount).toBe(0);
  });

  it("the send and the target are signed apart: moving text from one to the other is refused", async () => {
    const good = link("https://acme.test/?next=a:https://b.test/");
    const hash = good.pathname.split("/").pop();
    const moved = new URL(good);
    moved.pathname = `/api/cold-email/track/click/${encodeURIComponent("send-1:https://acme.test/?next=a")}/${hash}`;
    moved.searchParams.set("u", "https://b.test/");
    expect(await open(moved)).toEqual([404, null]);
  });

  it("a click's hash is no open's, and no quote mark is left in the link", () => {
    const good = link("https://acme.test/?a=&#39;");
    const hash = good.pathname.split("/").pop()!;
    expect(hash).toHaveLength(32);
    expect(verifyTrackingHash("send-1", hash) || verifyTrackingHash("send-1", hash.slice(0, 16))).toBe(false);
    expect(linksIn('<a href="https://acme.test/?a=&#39;">x</a>')[0]).not.toContain("'");
  });

  it("only web links are tracked; the others stay as written", () => {
    const others = ["mailto:a@acme.test", "tel:+15550100", "#top", "/offer", "sms:+15550100"];
    expect(linksIn(others.map((o) => `<a href="${o}">x</a>`).join("")).slice(0, others.length)).toEqual(others);
  });
});

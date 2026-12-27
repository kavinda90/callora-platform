/**
 * CAL-169 — the Resend rows of the outcome table (plan section 2), one at a
 * time, with the real `fetch` against a real local socket. Only the host is
 * changed. The mail server rows are in emailOutcome.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { outcomeOf } from "../lib/emailClaim.js";
import { sendResendEmail } from "../lib/resendClient.js";

const h = vi.hoisted(() => ({
  key: vi.fn(),
  giveUp: { current: new AbortController() },
}));
vi.mock("../config.js", () => ({ getServiceSecret: h.key }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  get giveUp() {
    return h.giveUp.current.signal;
  },
}));

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
const realFetch = globalThis.fetch;
let server: http.Server;
let port: number;
let requests: number;
let handler: Handler;
let arrived: () => void;
let received: Promise<void>;

beforeEach(async () => {
  h.key.mockImplementation(async () => "re_test");
  h.giveUp.current = new AbortController();
  requests = 0;
  received = new Promise((r) => (arrived = r));
  server = http.createServer((req, res) => {
    requests++;
    arrived();
    req.resume();
    req.on("end", () => handler(req, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    realFetch(url.replace("https://api.resend.com", `http://127.0.0.1:${port}`), init),
  );
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const outcomeOfSend = () =>
  sendResendEmail({ from: "a@b.test", to: "c@d.test", subject: "s", html: "h" }).then(
    (r) => ({ kind: "sent", vendorId: r.id }),
    outcomeOf,
  );
const answer = (status: number, body: unknown = { message: "no" }): Handler => (_req, res) => {
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify(body));
};

const REFUSED = { kind: "refused", retry: false };
const LATER = { kind: "refused", retry: true };
const UNKNOWN = { kind: "unknown" };

describe("Resend over a real socket", () => {
  it.each([
    [200, { id: "re-1" }, { kind: "sent", vendorId: "re-1" }],
    [200, {}, UNKNOWN],
    [200, { id: "" }, UNKNOWN],
    [202, "accepted", UNKNOWN],
    [302, {}, UNKNOWN],
    [400, {}, REFUSED],
    [401, {}, LATER],
    [403, {}, LATER],
    [404, {}, REFUSED],
    [408, {}, UNKNOWN],
    [409, {}, UNKNOWN],
    [422, {}, REFUSED],
    [429, {}, LATER],
    [500, {}, UNKNOWN],
    [502, {}, UNKNOWN],
    [503, {}, UNKNOWN],
    [504, {}, UNKNOWN],
  ])("%i %j", async (status, body, expected) => {
    handler = answer(status, body);
    expect(await outcomeOfSend()).toEqual(expected);
    expect(requests).toBe(1);
  });

  it("a redirect is not followed", async () => {
    handler = (_req, res) => res.writeHead(307, { location: `http://127.0.0.1:${port}/again` }).end();
    expect(await outcomeOfSend()).toEqual(UNKNOWN);
    expect(requests).toBe(1);
  });

  it("the connection is cut before the answer: unknown", async () => {
    handler = (req) => req.socket.destroy();
    expect(await outcomeOfSend()).toEqual(UNKNOWN);
    expect(requests).toBe(1);
  });

  it("the connection is cut inside an acceptance: unknown", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-length": "100" });
      res.write('{"id":', () => req.socket.destroy());
    };
    expect(await outcomeOfSend()).toEqual(UNKNOWN);
  });

  it("the connection is refused: try later", async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    expect(await outcomeOfSend()).toEqual(LATER);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });

  it("our key can't be read: try later, and Resend is not asked", async () => {
    h.key.mockRejectedValue(new Error("no key"));
    expect(await outcomeOfSend()).toEqual(LATER);
    expect(requests).toBe(0);
  });

  it("no answer: the request is cut after 30 s, unknown", async () => {
    handler = () => undefined;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let done = false;
    const outcome = outcomeOfSend().finally(() => (done = true));
    await received;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcome).toEqual(UNKNOWN);
  });

  it("a shutdown that can't wait cuts the request: unknown", async () => {
    handler = () => undefined;
    const outcome = outcomeOfSend();
    await received;
    h.giveUp.current.abort();
    expect(await outcome).toEqual(UNKNOWN);
    expect(requests).toBe(1);
  });

  it("asked after the shutdown gave up: nothing leaves, and it counts as unknown (D-012)", async () => {
    h.giveUp.current.abort();
    expect(await outcomeOfSend()).toEqual(UNKNOWN);
    expect(requests).toBe(0);
  });
});

it("a key with a line break at its end works (CAL-115)", async () => {
  h.key.mockImplementation(async () => "re_SECRET\n");
  handler = (_req, res) => void res.end('{"id":"m1"}');
  await sendResendEmail({ from: "a@b.test", to: "c@d.test", subject: "s", html: "h" }).catch(() => undefined);
  expect(requests).toBe(1);
});

it.each(["re_SECRET\nx", "re_SECRET x", "re_SECRET\u200b", ""])(
  "a badly pasted key %j: nothing is sent, and the stored reason doesn't quote it (CAL-115)",
  async (key) => {
    h.key.mockImplementation(async () => key);
    const err = await sendResendEmail({ from: "a@b.test", to: "c@d.test", subject: "s", html: "h" }).catch((e) => e);
    expect(String(err)).not.toContain("SECRET");
    expect(outcomeOf(err)).toMatchObject(LATER);
    expect(requests).toBe(0);
  },
);

/**
 * CAL-169 — the outcome table (plan section 2), one test per row. The mail
 * server rows use the real nodemailer against a real local socket; the Resend
 * rows use the real client with `fetch` replaced.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import net from "node:net";
import type { AddressInfo } from "node:net";
import nodemailer from "nodemailer";
import { resetResendRate } from "../lib/resendRate.js";
import { outcomeOf } from "../lib/emailClaim.js";
import { sendResendBatch, sendResendEmail } from "../lib/resendClient.js";

const h = vi.hoisted(() => ({ key: vi.fn(async () => "re_test") }));
vi.mock("../config.js", () => ({ getServiceSecret: h.key }));

const realFetch = globalThis.fetch;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  h.key.mockImplementation(async () => "re_test");
});

const send = () => sendResendEmail({ from: "a@b.test", to: "c@d.test", subject: "s", html: "h" });
const outcomeOfSend = () => send().then((r) => ({ kind: "sent", vendorId: r.id }), outcomeOf);
const answers = (status: number, body: unknown = { message: "no" }) =>
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status }));

const SENT = { kind: "sent", vendorId: "re-1" };
const REFUSED = { kind: "refused", retry: false };
const LATER = { kind: "refused", retry: true };
const UNKNOWN = { kind: "unknown" };

describe("Resend", () => {
  it("2xx with an id: sent", async () => {
    answers(200, { id: "re-1" });
    expect(await outcomeOfSend()).toEqual(SENT);
  });

  it.each([400, 404, 413, 422, 451])("%i: refused for good", async (status) => {
    answers(status);
    expect(await outcomeOfSend()).toEqual(REFUSED);
  });

  it.each([401, 403, 429])("%i: refused, try later", async (status) => {
    answers(status);
    expect(await outcomeOfSend()).toEqual(LATER);
  });

  it.each([301, 408, 409, 500, 502, 503])("%i: unknown", async (status) => {
    answers(status);
    expect(await outcomeOfSend()).toEqual(UNKNOWN);
  });

  it.each([{}, { id: "" }, null])("2xx with %j: unknown", async (body) => {
    answers(200, body);
    expect(await outcomeOfSend()).toEqual(UNKNOWN);
  });

  it("our key can't be read: try later, and nothing is requested", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    h.key.mockRejectedValue(new Error("secrets down"));
    expect(await outcomeOfSend()).toEqual(LATER);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("connection refused, from the real fetch: try later", async () => {
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    await new Promise((r) => server.close(r));
    vi.stubGlobal("fetch", () => realFetch(`http://127.0.0.1:${port}`));
    expect(await outcomeOfSend()).toEqual(LATER);
  });

  const failsWith = (cause: unknown) =>
    vi.stubGlobal("fetch", async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause });
    });

  it.each([
    ["DNS failure", { code: "ENOTFOUND", syscall: "getaddrinfo" }],
    ["DNS timeout", { code: "EAI_AGAIN", syscall: "getaddrinfo" }],
    ["connect timeout", { code: "UND_ERR_CONNECT_TIMEOUT" }],
    ["connect timeout of the system", { code: "ETIMEDOUT", syscall: "connect" }],
    ["every address refused", { errors: [{ code: "ECONNREFUSED" }, { code: "ENETUNREACH", syscall: "connect" }] }],
  ])("%s: try later", async (_label, cause) => {
    failsWith(cause);
    expect(await outcomeOfSend()).toEqual(LATER);
  });

  it.each([
    ["a cut connection", { code: "UND_ERR_SOCKET" }],
    ["a reset", { code: "ECONNRESET", syscall: "read" }],
    ["a timeout while reading", { code: "ETIMEDOUT", syscall: "read" }],
    ["one address that got through", { errors: [{ code: "ECONNREFUSED" }, { code: "ECONNRESET", syscall: "read" }] }],
  ])("%s: unknown", async (_label, cause) => {
    failsWith(cause);
    expect(await outcomeOfSend()).toEqual(UNKNOWN);
  });

  it("no answer in 30 s: the request is cut, unknown", async () => {
    resetResendRate();
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", (_url: string, init: { signal: AbortSignal }) => {
      signal = init.signal;
      return new Promise((_r, reject) => signal!.addEventListener("abort", () => reject(new DOMException("cut", "AbortError"))));
    });
    const outcome = outcomeOfSend();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toEqual(UNKNOWN);
  });

  it("a refusal whose body is lost is still a refusal", async () => {
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 422, text: async () => Promise.reject(new Error("cut")) }));
    expect(await outcomeOfSend()).toEqual(REFUSED);
  });

  it("an acceptance whose body is lost is unknown", async () => {
    vi.stubGlobal("fetch", async () => ({ ok: true, status: 200, text: async () => Promise.reject(new Error("cut")) }));
    expect(await outcomeOfSend()).toEqual(UNKNOWN);
  });
});

type Stage = "MAIL" | "RCPT" | "DATA" | "END" | "AUTH";

/** A mail server that answers `reply` at one stage; `null` cuts the connection there. */
async function mailServer(stage: Stage, reply: string | null) {
  const server = net.createServer((socket) => {
    let inData = false;
    const answer = (at: Stage, ok: string) => {
      if (at !== stage) return void socket.write(`${ok}\r\n`);
      if (reply === null) return void socket.destroy();
      socket.write(`${reply}\r\n`);
    };
    socket.on("error", () => undefined);
    socket.write("220 fake ESMTP\r\n");
    socket.on("data", (chunk) => {
      const text = chunk.toString();
      if (inData) {
        if (text.endsWith("\r\n.\r\n")) {
          inData = false;
          answer("END", "250 queued");
        }
        return;
      }
      const verb = text.slice(0, 4).toUpperCase();
      if (verb === "EHLO") socket.write(stage === "AUTH" ? "250-fake\r\n250 AUTH PLAIN\r\n" : "250 fake\r\n");
      else if (verb === "AUTH") answer("AUTH", "235 ok");
      else if (verb === "MAIL") answer("MAIL", "250 ok");
      else if (verb === "RCPT") answer("RCPT", "250 ok");
      else if (verb === "DATA") {
        inData = !(stage === "DATA");
        answer("DATA", "354 go");
      } else socket.write("250 ok\r\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return server;
}

async function smtpOutcome(port: number, host = "127.0.0.1", auth = false) {
  const transport = nodemailer.createTransport({
    host,
    port,
    secure: false,
    ignoreTLS: true,
    ...(auth ? { auth: { user: "u", pass: "p" } } : {}),
    connectionTimeout: 2_000,
    greetingTimeout: 2_000,
    socketTimeout: 500,
  });
  try {
    await transport.sendMail({ from: "a@b.test", to: "c@d.test", subject: "s", text: "t" });
    return "sent";
  } catch (err) {
    return outcomeOf(err);
  } finally {
    transport.close();
  }
}

async function against(stage: Stage, reply: string | null) {
  const server = await mailServer(stage, reply);
  try {
    return await smtpOutcome((server.address() as AddressInfo).port, "127.0.0.1", stage === "AUTH");
  } finally {
    server.close();
  }
}

describe("mail server", () => {
  it.each(["MAIL", "RCPT", "DATA", "END"] as const)("5xx at %s: refused for good", async (stage) => {
    expect(await against(stage, "550 no")).toEqual(REFUSED);
  });

  it.each(["MAIL", "RCPT", "DATA", "END"] as const)("4xx at %s: try later", async (stage) => {
    expect(await against(stage, "451 later")).toEqual(LATER);
  });

  it("a refused login: try later", async () => {
    expect(await against("AUTH", "535 bad credentials")).toEqual(LATER);
  });

  it("connection refused: try later", async () => {
    const server = await mailServer("MAIL", "250 ok");
    const { port } = server.address() as AddressInfo;
    await new Promise((r) => server.close(r));
    expect(await smtpOutcome(port)).toEqual(LATER);
  });

  it("DNS failure: try later", () => {
    expect(outcomeOf(Object.assign(new Error("x"), { code: "EDNS", command: "CONN" }))).toEqual(LATER);
  });

  it.each(["MAIL", "RCPT", "DATA", "END"] as const)("the connection cut at %s: unknown", async (stage) => {
    expect(await against(stage, null)).toEqual(UNKNOWN);
  });

  it("no answer after the message: unknown", async () => {
    expect(await against("END", "")).toEqual(UNKNOWN);
  });

  it("anything else: unknown", () => {
    for (const err of [new Error("x"), null, undefined, { code: "ESOCKET", command: "CONN" }]) {
      expect(outcomeOf(err)).toEqual(UNKNOWN);
    }
  });
});

describe("Resend batch (same request, time limit and outcomes as one email)", () => {
  const mail = (to: string, reply_to?: string) => ({ from: "a@b.test", to, subject: "s", html: "h", reply_to });
  const batch = () => sendResendBatch([mail("c@d.test", "r@b.test"), mail("e@d.test")]);

  it("one request to the batch endpoint; ids in order", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ data: [{ id: "1" }, { id: "2" }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    expect(await batch()).toEqual(["1", "2"]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe("https://api.resend.com/emails/batch");
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual([
      { from: "a@b.test", to: "c@d.test", subject: "s", html: "h", reply_to: "r@b.test" },
      { from: "a@b.test", to: "e@d.test", subject: "s", html: "h" },
    ]);
    expect(h.key).toHaveBeenCalledWith("RESEND_API_KEY");
  });

  it.each([
    ["no body", null, [null, null]],
    ["no list", { data: { id: "1" } }, [null, null]],
    ["a list of another length", { data: [{ id: "1" }] }, [null, null]],
    ["one id missing", { data: [{ id: "1" }, { id: "" }] }, ["1", null]],
  ])("2xx with %s: those are unknown", async (_what, body, ids) => {
    answers(200, body);
    expect(await batch()).toEqual(ids);
  });

  it.each([[422, REFUSED], [429, LATER], [500, UNKNOWN]])("%i: %j for the whole batch", async (status, outcome) => {
    answers(status);
    expect(await batch().catch(outcomeOf)).toEqual(outcome);
  });
});

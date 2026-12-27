/**
 * CAL-158 — an email that wasn't sent is never reported as sent, and a mail
 * server that hangs doesn't hold the request for minutes. CAL-159 — no address
 * in the log. Real route, real nodemailer, local mail servers.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const TO = "someone.private@customer.test";
let printed: unknown[] = [];
let open: Array<{ close: () => void }> = [];

/** The email module keeps its connection settings, so each test loads a fresh one. */
async function start(): Promise<string> {
  vi.resetModules();
  const { default: router } = await import("../routes/send.js");
  const app = express();
  app.use(express.json());
  app.use("/internal", router);
  const server: Server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  open.push({ close: () => (server.closeAllConnections(), server.close()) });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/send-email`;
}

/** A mail server that answers each line it gets with `reply`; undefined: silence. */
async function mailServer(greeting: string | undefined, reply: (line: string) => string | undefined) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    if (greeting) socket.write(`${greeting}\r\n`);
    let data = false;
    socket.on("data", (chunk) => {
      const text = chunk.toString();
      if (data && !text.endsWith("\r\n.\r\n")) return;
      const answer = data ? "250 queued" : reply(text.trim());
      data = answer?.startsWith("354") ?? false;
      if (answer) socket.write(`${answer}\r\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  open.push({ close: () => (sockets.forEach((s) => s.destroy()), server.close()) });
  process.env.SMTP_HOST = "127.0.0.1";
  process.env.SMTP_PORT = String((server.address() as AddressInfo).port);
}

async function send(url: string) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ template: "passwordReset", to: TO, data: { resetUrl: "https://app.test/r" } }),
  });
  return { status: res.status, body: await res.json() };
}
const normal = (line: string) => (line === "DATA" ? "354 go on" : line === "QUIT" ? "221 bye" : "250 ok");
const text = () => JSON.stringify(printed, (_k, v) => (v instanceof Error ? { ...v, message: v.message, stack: v.stack } : v));

const saved = { host: process.env.SMTP_HOST, port: process.env.SMTP_PORT, user: process.env.SMTP_USER };
beforeAll(() => {
  for (const m of ["log", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...args) => void printed.push(...args));
  }
});
beforeEach(() => {
  printed = [];
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_USER;
});
afterEach(() => {
  open.forEach((s) => s.close());
  open = [];
});
afterAll(() => {
  vi.restoreAllMocks();
  for (const [key, value] of [["SMTP_HOST", saved.host], ["SMTP_PORT", saved.port], ["SMTP_USER", saved.user]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("POST /internal/send-email", () => {
  it("sent: ok", async () => {
    await mailServer("220 hi", normal);
    expect(await send(await start())).toEqual({ status: 200, body: { ok: true } });
    expect(text()).not.toContain(TO);
  });

  it("no mail server set up: an error, not ok", async () => {
    expect(await send(await start())).toEqual({ status: 503, body: { error: "EMAIL_NOT_CONFIGURED" } });
  });

  it("refused by the mail server: an error, and no address or server text in the log", async () => {
    await mailServer("220 hi", (line) => (line.startsWith("RCPT") ? `550 ${TO} unknown CANARY` : normal(line)));
    expect(await send(await start())).toEqual({ status: 500, body: { error: "Failed to send email" } });
    expect(text()).not.toMatch(/someone\.private|CANARY/);
    expect(text()).toContain("EENVELOPE");
    expect(text()).toContain('"smtp":550');
  });

  it.each([
    ["never greets", undefined, 5_000],
    ["stops answering", "220 hi", 12_000],
  ])("a mail server that %s: \"may have been sent\" within the limit", async (_name, greeting, limit) => {
    await mailServer(greeting, () => undefined);
    const url = await start();
    const began = Date.now();
    expect(await send(url)).toEqual({ status: 502, body: { error: "EMAIL_RESULT_UNKNOWN", explanation: expect.stringContaining("may have been sent") } });
    const took = Date.now() - began;
    expect(took).toBeGreaterThan(limit - 500);
    expect(took).toBeLessThan(limit + 3_000);
  }, 25_000);

  it("a mail server that answers slowly: one limit for all steps together (CAL-163)", async () => {
    const server = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.write("220 hi\r\n");
      let data = false;
      socket.on("data", (chunk) => {
        if (data && !chunk.toString().endsWith("\r\n.\r\n")) return;
        const reply = data ? "250 queued" : normal(chunk.toString().trim());
        data = reply.startsWith("354");
        setTimeout(() => socket.destroyed || socket.write(`${reply}\r\n`), 4_000);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    open.push({ close: () => server.close() });
    process.env.SMTP_HOST = "127.0.0.1";
    process.env.SMTP_PORT = String((server.address() as AddressInfo).port);
    const url = await start();
    const began = Date.now();
    expect((await send(url)).status).toBe(502);
    expect(Date.now() - began).toBeLessThan(14_000);
  }, 25_000);

  it("the connection ends after the message, before the answer: may have been sent", async () => {
    let socket: net.Socket | undefined;
    const server = net.createServer((s) => {
      socket = s;
      s.on("error", () => undefined);
      s.write("220 hi\r\n");
      let data = false;
      s.on("data", (chunk) => {
        if (data) return void (chunk.toString().endsWith("\r\n.\r\n") && s.destroy());
        const reply = normal(chunk.toString().trim());
        data = reply.startsWith("354");
        s.write(`${reply}\r\n`);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    open.push({ close: () => (socket?.destroy(), server.close()) });
    process.env.SMTP_HOST = "127.0.0.1";
    process.env.SMTP_PORT = String((server.address() as AddressInfo).port);
    expect((await send(await start())).status).toBe(502);
  });
});

/** CAL-088 review 1: strangers can't fill the memory of the process that also runs billing. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";
import { signedBody } from "../lib/webhookBody.js";

const SIGNATURE = "ab".repeat(32);
let server: http.Server;
let port: number;
let read: number;
const open: net.Socket[] = [];

beforeEach(async () => {
  read = 0;
  const app = express();
  app.post("/w", signedBody("x-sig", (_body, signature) => !signature.startsWith("ba")), (req, res) => {
    read++;
    res.json({ bytes: Buffer.isBuffer(req.body) ? req.body.length : 0 });
  });
  app.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({});
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  for (const socket of open.splice(0)) socket.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${port}/w`, { method: "POST", body, headers: { "x-sig": SIGNATURE, "content-type": "application/json", ...headers } });

/** A request whose body never ends. */
async function hang(address: string): Promise<net.Socket> {
  const socket = net.connect(port, "127.0.0.1");
  open.push(socket);
  socket.on("error", () => undefined);
  socket.write(`POST /w HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nx-sig: ${SIGNATURE}\r\nx-forwarded-for: ${address}\r\nContent-Length: 1000\r\n\r\nabc`);
  await new Promise((r) => setTimeout(r, 5));
  return socket;
}

describe("signedBody", () => {
  it("reads a body of 1.9 MB, with either form of the signature", async () => {
    expect(await (await post("x".repeat(1_900_000))).json()).toEqual({ bytes: 1_900_000 });
    expect((await post("x", { "x-sig": `sha256=${SIGNATURE}` })).status).toBe(200);
  });

  it.each([undefined, "", "zz", "ab".repeat(31), `${"ab".repeat(32)}ab`])("the signature %s: 401, body not read", async (signature) => {
    const res = await fetch(`http://127.0.0.1:${port}/w`, { method: "POST", body: "x", headers: signature === undefined ? {} : { "x-sig": signature } });
    expect(res.status).toBe(401);
    expect(read).toBe(0);
  });

  it("too large: 413; packed: refused without unpacking", async () => {
    // The answer can come while the body is still being sent.
    const large = await post("x".repeat(2_100_000)).then((r) => r.status, () => 413);
    expect(large).toBe(413);
    expect((await post(new Uint8Array(zlib.gzipSync("x".repeat(100))), { "content-encoding": "gzip" })).status).toBe(415);
    expect(read).toBe(0);
  });

  it("one address can't take the places of others, and places come back", async () => {
    const slow: net.Socket[] = [];
    for (let i = 0; i < 10; i++) slow.push(await hang("203.0.113.1"));
    expect((await post("x", { "x-forwarded-for": "203.0.113.1" })).status).toBe(503);
    expect((await post("x", { "x-forwarded-for": "203.0.113.2" })).status).toBe(200);
    slow[0].destroy();
    await new Promise((r) => setTimeout(r, 30));
    expect((await post("x", { "x-forwarded-for": "203.0.113.1" })).status).toBe(200);
  });

  it("never more than 40 strangers at once; an address that has signed correctly still gets in", async () => {
    expect((await post("x", { "x-forwarded-for": "198.51.100.1" })).status).toBe(200);
    expect((await post("x", { "x-forwarded-for": "198.51.100.2", "x-sig": "ba".repeat(32) })).status).toBe(401);
    for (let i = 0; i < 40; i++) await hang(`203.0.113.${10 + Math.floor(i / 10)}`);
    expect((await post("x", { "x-forwarded-for": "203.0.113.99" })).status).toBe(503);
    expect((await post("x", { "x-forwarded-for": "198.51.100.2" })).status).toBe(503);
    expect((await post("x", { "x-forwarded-for": "198.51.100.1" })).status).toBe(200);
    // Only the last address counts: the first can be made up.
    expect((await post("x", { "x-forwarded-for": "198.51.100.1, 203.0.113.99" })).status).toBe(503);
  });

  it("tiny chunks arrive whole, and cost little more memory than they are long", async () => {
    const socket = net.connect(port, "127.0.0.1");
    open.push(socket);
    const answer = new Promise<string>((r) => socket.once("data", (d) => r(d.toString())));
    socket.write(`POST /w HTTP/1.1\r\nHost: x\r\nx-sig: ${SIGNATURE}\r\nTransfer-Encoding: chunked\r\n\r\n`);
    const before = process.memoryUsage();
    const used = () => { const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers - before.heapUsed - before.arrayBuffers; };
    // The last chunk is held back, so everything read is still kept.
    for (let i = 0; i < 50; i++) await new Promise((r) => socket.write("1\r\nx\r\n".repeat(10_000), r));
    await new Promise((r) => setTimeout(r, 300));
    (globalThis as { gc?: () => void }).gc?.();
    const peak = used();
    socket.write("0\r\n\r\n");
    expect(await answer).toContain('{"bytes":500000}');
    if ((globalThis as { gc?: () => void }).gc) expect(peak).toBeLessThan(20_000_000);
  });

  it("chunks beyond the limit: 413", async () => {
    const socket = net.connect(port, "127.0.0.1");
    open.push(socket);
    socket.on("error", () => undefined);
    const answer = new Promise<string>((r) => socket.once("data", (d) => r(d.toString())));
    socket.write(`POST /w HTTP/1.1\r\nHost: x\r\nx-sig: ${SIGNATURE}\r\nTransfer-Encoding: chunked\r\n\r\n`);
    for (let i = 0; i < 21; i++) socket.write(`186a0\r\n${"x".repeat(100_000)}\r\n`);
    expect(await answer).toContain("413");
    expect(read).toBe(0);
  });

  it("a body that doesn't arrive in 10 seconds is dropped", async () => {
    const socket = await hang("203.0.113.1");
    const started = Date.now();
    await new Promise((r) => socket.once("close", r));
    expect(Date.now() - started).toBeLessThan(11_000);
  }, 15_000);
});

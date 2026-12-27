/**
 * CAL-037 criteria 8 and 9, through the real worker. Fake database, real local
 * servers. `h.allowLoopback` swaps in a sender that may reach 127.0.0.1; off,
 * the worker gets the real one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import http from "node:http";
import net, { type AddressInfo } from "node:net";

const h = vi.hoisted(() => ({
  allowLoopback: false,
  calls: [] as unknown[][],
  row: {} as Record<string, unknown>,
  updates: [] as Record<string, unknown>[],
}));

vi.mock("../lib/publicPost.js", async () => {
  const actual = await vi.importActual<typeof import("../lib/publicPost.js")>("../lib/publicPost.js");
  const loopback = actual.createPublicPost({ isPublic: (address) => address === "127.0.0.1" });
  return {
    ...actual,
    postPublic: (...args: Parameters<typeof actual.postPublic>) => {
      h.calls.push(args);
      return (h.allowLoopback ? loopback : actual.postPublic)(...args);
    },
  };
});
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: {
    webhookDelivery: {
      findUnique: async () => h.row,
      update: async ({ data }: { data: Record<string, unknown> }) => void h.updates.push(data),
    },
  },
  logger: { warn: () => undefined },
  isOrgBlocked: async () => false,
}));

import { webhookDeliveryWorker } from "../workers/webhookDeliveryWorker.js";

const servers: net.Server[] = [];
async function listen(server: net.Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}

function deliver(url: string, attempts = 0) {
  h.row = {
    id: "d",
    event: "DEAL_WON",
    payload: { event: "test.ping", message: "é" },
    attempts,
    webhook: { organizationId: "org", url, secret: "s3cret", active: true, deletedAt: null },
  };
  return webhookDeliveryWorker({ data: { deliveryId: "d" }, opts: { attempts: 3 } } as never);
}

beforeEach(() => {
  h.allowLoopback = false;
  h.calls.length = 0;
  h.updates.length = 0;
  vi.stubEnv("NODE_ENV", "development");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map((server) => {
      if (server instanceof http.Server) server.closeAllConnections();
      return new Promise((done) => server.close(done));
    })
  );
});

describe("webhook destination", () => {
  it("https://127.0.0.1: no connection, FAILED, not retried", async () => {
    vi.stubEnv("NODE_ENV", "production");
    let connections = 0;
    const port = await listen(
      net.createServer((socket) => {
        connections++;
        socket.destroy();
      })
    );
    await expect(deliver(`https://127.0.0.1:${port}/`)).resolves.toEqual({ status: "FAILED", code: undefined });
    expect(connections).toBe(0);
    expect(h.updates).toEqual([
      expect.objectContaining({ status: "FAILED", responseBody: "destination not allowed", responseCode: null, attempts: 1 }),
    ]);
  });

  it("307: one request, none to the target, FAILED, the answer not stored", async () => {
    h.allowLoopback = true;
    let asked = 0;
    let internal = 0;
    const target = await listen(
      http.createServer((_req, res) => {
        internal++;
        res.end("internal data");
      })
    );
    const port = await listen(
      http.createServer((_req, res) => {
        asked++;
        res.writeHead(307, { location: `http://127.0.0.1:${target}/internal` }).end("moved");
      })
    );
    await expect(deliver(`http://127.0.0.1:${port}/`)).resolves.toEqual({ status: "FAILED", code: 307 });
    expect([asked, internal]).toEqual([1, 0]);
    expect(h.updates[0]).toMatchObject({ status: "FAILED", responseCode: 307, responseBody: "redirects are not followed" });
  });

  it("signed headers and body as before; the worker passes no resolver or address test", async () => {
    h.allowLoopback = true;
    let received: { headers: http.IncomingHttpHeaders; body: string } | undefined;
    const port = await listen(
      http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          received = { headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
          res.end("thanks\u0000");
        });
      })
    );
    await expect(deliver(`http://127.0.0.1:${port}/`)).resolves.toEqual({ status: "SUCCESS", code: 200 });
    const body = JSON.stringify({ event: "test.ping", message: "é" });
    expect(received!.body).toBe(body);
    expect(received!.headers).toMatchObject({
      "content-type": "application/json",
      "x-callora-event": "DEAL_WON",
      "x-callora-delivery": "d",
      "x-callora-signature": `sha256=${crypto.createHmac("sha256", "s3cret").update(body).digest("hex")}`,
      "x-callora-timestamp": expect.stringMatching(/^\d{4}-.*Z$/),
    });
    expect(h.updates[0]).toMatchObject({ status: "SUCCESS", responseBody: "thanks" });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toHaveLength(2);
    expect(Object.keys(h.calls[0][1] as object).sort()).toEqual(["body", "headers"]);
  });

  it.each([
    [200, "SUCCESS"],
    [404, "FAILED"],
  ])("%i is %s", async (code, status) => {
    h.allowLoopback = true;
    const port = await listen(http.createServer((_req, res) => void res.writeHead(code).end("answer")));
    await expect(deliver(`http://127.0.0.1:${port}/`)).resolves.toEqual({ status, code });
  });

  it.each([429, 500])("%i is retried", async (code) => {
    h.allowLoopback = true;
    const port = await listen(http.createServer((_req, res) => void res.writeHead(code).end("busy")));
    await expect(deliver(`http://127.0.0.1:${port}/`)).rejects.toThrow(`webhook responded ${code} (will retry in 30s)`);
    expect(h.updates[0]).toMatchObject({ status: "RETRYING", responseCode: code, responseBody: "busy" });
  });

  it("connection error: only the code is stored and thrown; FAILED at the last attempt", async () => {
    h.allowLoopback = true;
    const port = await listen(http.createServer());
    const server = servers.pop()!;
    await new Promise((done) => server.close(done));
    const url = `http://127.0.0.1:${port}/hook?token=abc`;

    await expect(deliver(url)).rejects.toThrow(/^ECONNREFUSED \(will retry in 30s\)$/);
    await expect(deliver(url, 2)).resolves.toEqual({ status: "FAILED", code: undefined });
    expect(h.updates.map((u) => [u.status, u.responseBody])).toEqual([
      ["RETRYING", "network: ECONNREFUSED"],
      ["FAILED", "network: ECONNREFUSED"],
    ]);
  });
});

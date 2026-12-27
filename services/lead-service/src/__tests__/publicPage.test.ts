/**
 * CAL-238: the website of a lead is read from public addresses only. Real local
 * servers; the resolver and the address test let 127.0.0.1 through where a test
 * needs a connection.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { isPublicAddress, logger } from "@callora/shared";
import { readPublicPage } from "../lib/publicPage.js";
import { enrichLead } from "../services/enrichment.js";

const servers: http.Server[] = [];
async function serve(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return (server.address() as AddressInfo).port;
}
const page = (html: string, headers = {}): http.RequestListener => (_req, res) =>
  void res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers }).end(html);

const local = {
  resolve: async () => [{ address: "127.0.0.1", family: 4 }],
  isPublic: (address: string) => address === "127.0.0.1" || isPublicAddress(address),
  isPublicName: (name: string) => name === "localhost",
  timeoutMs: 2_000,
};
const read = (port: number, more = {}) => readPublicPage(`http://localhost:${port}/`, { ...local, ...more });

afterEach(() => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

it.each(["http://127.0.0.1:4007/", "http://169.254.169.254/latest", "http://redis:6379/", "http://platform-service:4007/", "http://a:b@shop.test/", "https://shop.test:22/", "file:///etc/passwd"])(
  "%s is never asked",
  async (address) => {
    const resolve = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    await expect(readPublicPage(address, { resolve })).rejects.toMatchObject({ name: "DestinationNotAllowedError" });
    expect(resolve).not.toHaveBeenCalled();
  },
);

it("a public name with an internal address is refused", async () => {
  const hit = vi.fn();
  const port = await serve(hit);
  const only = { ...local, isPublicName: () => true, isPublic: isPublicAddress };
  await expect(readPublicPage(`http://localhost:${port}/`, only)).rejects.toMatchObject({ name: "DestinationNotAllowedError" });
  expect(hit).not.toHaveBeenCalled();
});

describe("redirects", () => {
  const to = (location: string) => serve((_req, res) => void res.writeHead(302, { location }).end());

  it("are followed to another public page", async () => {
    const target = await serve(page("<title>Shop</title>"));
    expect(await read(await to(`http://localhost:${target}/home`))).toBe("<title>Shop</title>");
  });

  it.each(["http://10.0.0.5/", "http://redis:6379/", "//169.254.169.254/latest", "file:///etc/passwd"])("not to %s", async (location) => {
    await expect(read(await to(location))).rejects.toMatchObject({ name: "DestinationNotAllowedError" });
  });

  it("end after three", async () => {
    let asked = 0;
    const port = await serve((_req, res) => (asked++, void res.writeHead(302, { location: "/again" }).end()));
    expect(await read(port)).toBeNull();
    expect(asked).toBe(4);
  });
});

it("keeps no connection for the next page", async () => {
  const seen: unknown[] = [];
  await read(await serve((req, res) => (seen.push(req.headers.connection), page("x")(req, res))));
  expect(seen).toEqual(["close"]);
});

it("reads the start of a page only", async () => {
  expect(await read(await serve(page("x".repeat(5_000))), { maxBytes: 1_000 })).toHaveLength(1_000);
});

it.each<[string, http.RequestListener]>([
  ["an error page", (_req, res) => void res.writeHead(500, { "content-type": "text/html" }).end("no")],
  ["no page", (_req, res) => void res.writeHead(200, { "content-type": "application/json" }).end("{}")],
  ["a packed answer that wasn't asked for", page("x", { "content-encoding": "gzip" })],
])("nothing from %s", async (_name, handler) => {
  expect(await read(await serve(handler))).toBeNull();
});

it("has one time limit, also for a page that never ends", async () => {
  const port = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).write("<title>");
  });
  await expect(read(port, { timeoutMs: 100 })).rejects.toMatchObject({ name: "PublicRequestError", code: "TIMEOUT" });
});

it("an enrichment asks no internal address, and the log doesn't name it", async () => {
  const hit = vi.fn(page("<title>SECRET</title>"));
  const port = await serve(hit);
  const log = vi.spyOn(logger, "info");
  const out = await enrichLead({ organizationId: "a", businessName: "B", notes: `Plumbing http://127.0.0.1:${port}/private` });
  expect(out.website).toBeUndefined();
  expect(out.industry).toBe("Plumbing");
  expect(hit).not.toHaveBeenCalled();
  expect(log.mock.calls).toEqual([[{ organizationId: "a", code: "DESTINATION_NOT_ALLOWED" }, expect.any(String)]]);
});

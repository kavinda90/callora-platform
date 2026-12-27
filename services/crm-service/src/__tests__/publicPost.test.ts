/**
 * CAL-037 criteria 8 and 9: where a tenant webhook may connect to. Real local
 * servers on 127.0.0.1. The resolver and address test are injected, because
 * the real ones refuse loopback; no name here is ever looked up for real.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import dns from "node:dns";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import zlib from "node:zlib";
import { DestinationNotAllowedError, isPublicAddress } from "@callora/shared";
import {
  createPublicPost,
  type PublicPostDependencies,
} from "../lib/publicPost.js";

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];

async function listen(server: net.Server): Promise<number> {
  servers.push(server);
  server.on("connection", (socket: net.Socket) => sockets.push(socket));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}
const serve = (handler: http.RequestListener) => listen(http.createServer(handler));

const v4 = (address: string) => ({ address, family: 4 });
/** The real check, with only the test server's address let through. */
const loopbackAllowed = (address: string) => address === "127.0.0.1" || isPublicAddress(address);

function poster(overrides: Partial<PublicPostDependencies> = {}) {
  const resolve = vi.fn(overrides.resolve ?? (async () => [v4("127.0.0.1")]));
  const post = createPublicPost({
    isPublic: loopbackAllowed,
    isPublicName: () => true,
    timeoutMs: 2000,
    ...overrides,
    resolve,
  });
  return { resolve, post };
}

// The network guard of the tests lets one name through, "localhost", which the
// real name check refuses. So the tests that connect by name let it through too.
const request = { headers: { "content-type": "application/json", "x-callora-signature": "sha256=ab" }, body: '{"n":"é"}' };

beforeEach(() => vi.stubEnv("NODE_ENV", "development"));
afterEach(async () => {
  vi.unstubAllEnvs();
  sockets.splice(0).forEach((socket) => socket.destroy());
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

describe("which addresses are public", () => {
  it.each([
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.255.0.9", "169.254.169.254",
    "172.16.0.1", "172.31.255.255", "192.0.0.8", "192.0.2.1", "192.88.99.1", "192.168.1.1", "198.18.0.1",
    "198.19.255.255", "198.51.100.7", "203.0.113.9", "224.0.0.1", "240.0.0.1", "255.255.255.255",
    "::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "::ffff:a00:1", "64:ff9b::a00:1", "fc00::1", "fd12::1",
    "fe80::1", "fe80::1%en0", "ff02::1", "2001::1", "2001:db8::1", "2002:a00:1::", "3fff::1", "5f00::1",
    "", "example.com",
  ])("%j is refused", (address) => expect(isPublicAddress(address)).toBe(false));

  it.each([
    "1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1",
    "198.17.0.1", "223.255.255.255", "2606:4700:4700::1111", "2a00:1450:4009::200e", "2001:4860:4860::8888",
  ])("%s is public", (address) => expect(isPublicAddress(address)).toBe(true));
});

describe("refused before anything is looked up or connected", () => {
  // The real address test: nothing is injected but the resolver.
  const refused = async (url: string) => {
    const resolve = vi.fn(async () => [v4("93.184.216.34")]);
    await expect(createPublicPost({ resolve })(url, request)).rejects.toBeInstanceOf(DestinationNotAllowedError);
    expect(resolve).not.toHaveBeenCalled();
  };

  it.each([
    "https://127.0.0.1/", "https://127.1/", "https://2130706433/", "https://0x7f000001/", "https://127.0.0.1./",
    "https://169.254.169.254/latest", "https://10.0.0.5/", "https://[::1]/", "https://[::ffff:127.0.0.1]/",
    "https://[::ffff:7f00:1]/", "https://[fd00::1]:8443/",
  ])("literal address %s", refused);

  it.each([
    "https://localhost/", "https://localhost./", "https://redis/", "https://calling-service:4004/",
    "https://api.localhost/", "https://db.internal/", "https://DB.Internal./", "https://printer.local/",
    "https://router.home.arpa/",
  ])("internal name %s", refused);

  it.each([
    "https://user:pw@hooks.example.com/", "https://user@hooks.example.com/", "https://hooks.example.com:22/",
    "https://hooks.example.com:25/", "https://hooks.example.com:80/", "https://hooks.example.com:0/",
    "ftp://hooks.example.com/", "file:///etc/passwd", "not a url",
  ])("%s", refused);

  it("http outside development", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await refused("http://hooks.example.com/");
  });
});

describe("the address connected to is the address checked", () => {
  let hits: number;
  let port: number;
  beforeEach(async () => {
    hits = 0;
    port = await serve((_req, res) => {
      hits++;
      res.end("ok");
    });
  });

  it("one lookup: a second answer that is private is never asked for", async () => {
    const resolve = vi
      .fn<PublicPostDependencies["resolve"]>()
      .mockResolvedValueOnce([v4("127.0.0.1")])
      .mockResolvedValue([v4("10.0.0.1")]);
    const { post } = poster({ resolve });
    const url = `http://localhost:${port}/`;
    await expect(post(url, request)).resolves.toEqual({ status: 200, text: "ok" });
    expect(resolve).toHaveBeenCalledTimes(1);
    // The name has moved by the next delivery: judged again, and refused.
    await expect(post(url, request)).rejects.toBeInstanceOf(DestinationNotAllowedError);
    expect(hits).toBe(1);
  });

  it.each([
    ["public and private", ["127.0.0.1", "10.0.0.1"]],
    ["private first", ["10.0.0.1", "127.0.0.1"]],
    ["IPv4-mapped", ["::ffff:127.0.0.1"]],
  ])("a name resolving to %s is refused", async (_name, addresses) => {
    const { post } = poster({
      resolve: async () => addresses.map((address) => ({ address, family: net.isIP(address) })),
    });
    await expect(post(`http://localhost:${port}/`, request)).rejects.toBeInstanceOf(DestinationNotAllowedError);
    expect(hits).toBe(0);
  });

  it("also when Node asks the lookup for one address only", async () => {
    const before = net.getDefaultAutoSelectFamily();
    net.setDefaultAutoSelectFamily(false);
    try {
      await expect(poster().post(`http://localhost:${port}/`, request)).resolves.toMatchObject({ status: 200 });
      const mixed = poster({ resolve: async () => [v4("127.0.0.1"), v4("10.0.0.1")] });
      await expect(mixed.post(`http://localhost:${port}/`, request)).rejects.toBeInstanceOf(DestinationNotAllowedError);
      expect(hits).toBe(1);
    } finally {
      net.setDefaultAutoSelectFamily(before);
    }
  });

  it("https uses the same lookup", async () => {
    const { post, resolve } = poster();
    // A plain server can't answer the handshake: it is reached, then the request fails.
    await expect(post(`https://localhost:${port}/`, request)).rejects.toMatchObject({ name: "PublicRequestError" });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(sockets.length).toBeGreaterThan(0);
  });

  it("no connection is reused", async () => {
    const { post } = poster();
    await post(`http://localhost:${port}/`, request);
    await post(`http://localhost:${port}/`, request);
    expect(sockets).toHaveLength(2);
  });
});

describe("what is sent", () => {
  it("is what fetch sent, except that the connection is closed", async () => {
    const wire: string[] = [];
    const port = await listen(
      net.createServer((socket) => {
        let received = "";
        socket.on("data", (chunk) => {
          received += chunk.toString("utf8");
          if (!received.endsWith(request.body)) return;
          wire.push(received);
          socket.end("HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        });
      })
    );
    const url = `http://127.0.0.1:${port}/hook?a=1&b=%20`;
    await fetch(url, { method: "POST", ...request });
    await poster().post(url, request);
    expect(wire[1]).toBe(wire[0].replace("connection: keep-alive", "connection: close"));
  });
});

describe("redirects", () => {
  it.each([301, 302, 303, 307, 308])("%i is not followed", async (status) => {
    let internal = 0;
    let asked = 0;
    const target = await serve((_req, res) => {
      internal++;
      res.end("secret");
    });
    const port = await serve((_req, res) => {
      asked++;
      res.writeHead(status, { location: `http://127.0.0.1:${target}/numbers` }).end("moved");
    });
    await expect(poster().post(`http://localhost:${port}/`, request)).resolves.toEqual({ status, text: "" });
    expect([asked, internal]).toEqual([1, 0]);
  });
});

describe("bounded time and memory", () => {
  const post = (port: number, timeoutMs = 2000) => poster({ timeoutMs }).post(`http://localhost:${port}/`, request);

  /** Writes until the client goes away. */
  const endless = (chunk: Buffer, headers: Record<string, string> = {}) =>
    serve((_req, res) => {
      res.writeHead(200, headers);
      const write = () => {
        while (!res.destroyed && res.write(chunk));
      };
      res.on("drain", write);
      write();
    });

  it("a body that never ends is read for 1000 characters and dropped", async () => {
    const port = await endless(Buffer.alloc(4096, "a"));
    await expect(post(port)).resolves.toEqual({ status: 200, text: "a".repeat(1000) });
    await vi.waitFor(() => expect(sockets.every((s) => s.destroyed)).toBe(true));
  });

  it("a body that stops half way ends at the time limit, keeping the status", async () => {
    const port = await serve((_req, res) => void res.writeHead(200).write("half"));
    await expect(post(port, 200)).resolves.toEqual({ status: 200, text: "half" });
  });

  it("no answer at all", async () => {
    const port = await serve(() => undefined);
    await expect(post(port, 200)).rejects.toMatchObject({ code: "TIMEOUT", message: "TIMEOUT" });
  });

  it("a lookup that never answers", async () => {
    const { post: hanging } = poster({ resolve: () => new Promise(() => undefined), timeoutMs: 200 });
    await expect(hanging("http://localhost/", request)).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it.each([
    ["gzip", zlib.gzipSync],
    ["deflate", zlib.deflateSync],
    ["br", zlib.brotliCompressSync],
  ])("%s: a small answer is read, a huge one only at its start", async (encoding, compress) => {
    for (const [body, expected] of [["héllo", "héllo"], ["z".repeat(50_000_000), "z".repeat(1000)], ["y".repeat(999) + "😀".repeat(9), "y".repeat(999)]]) {
      const packed = compress(Buffer.from(body));
      const port = await serve((_req, res) => void res.writeHead(200, { "content-encoding": encoding }).end(packed));
      await expect(post(port, 5000)).resolves.toEqual({ status: 200, text: expected });
    }
  });

  it("compressed data that never yields a character is cut off by size", async () => {
    // A gzip header, then empty deflate blocks for ever.
    const port = await serve((_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip" });
      res.write(Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]));
      const blocks = Buffer.alloc(5 * 2000, Buffer.from([0, 0, 0, 0xff, 0xff]));
      const write = () => {
        while (!res.destroyed && res.write(blocks));
      };
      res.on("drain", write);
      write();
    });
    const started = Date.now();
    await expect(post(port, 8000)).resolves.toEqual({ status: 200, text: "" });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it.each(["compress", "gzip, gzip", "gzip"])("unreadable encoding (%s): the status, no text", async (encoding) => {
    const port = await serve((_req, res) => void res.writeHead(200, { "content-encoding": encoding }).end("junk"));
    await expect(post(port)).resolves.toEqual({ status: 200, text: "" });
  });

  it("an upgrade answer doesn't hang", async () => {
    const port = await listen(
      net.createServer((socket) =>
        socket.once("data", () => socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n"))
      )
    );
    await expect(post(port)).rejects.toMatchObject({ name: "PublicRequestError" });
  });
});

describe("errors name a code only", () => {
  it("connection refused", async () => {
    const port = await serve((_req, res) => void res.end());
    const server = servers.pop()!;
    await new Promise((done) => server.close(done));
    await expect(poster().post(`http://localhost:${port}/path?token=abc`, request)).rejects.toMatchObject({
      code: "ECONNREFUSED",
      message: "ECONNREFUSED",
    });
  });

  it("failed lookup", async () => {
    const { post } = poster({
      resolve: async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND localhost"), { code: "ENOTFOUND" });
      },
    });
    await expect(post("http://localhost/", request)).rejects.toMatchObject({ message: "ENOTFOUND" });
  });
});

describe("the real name lookup (CAL-037)", () => {
  const error = (code: string) => Object.assign(new Error("dns"), { code });
  const answers = (four: string[] | Error, six: string[] | Error) => {
    const say = (value: string[] | Error) => async () => {
      if (value instanceof Error) throw value;
      return value;
    };
    vi.spyOn(dns.promises.Resolver.prototype, "resolve4").mockImplementation(say(four) as never);
    vi.spyOn(dns.promises.Resolver.prototype, "resolve6").mockImplementation(say(six) as never);
  };
  const post = (port: number, isPublic = loopbackAllowed) =>
    createPublicPost({ isPublic, isPublicName: () => true, timeoutMs: 2000 })(`http://localhost:${port}/`, request);
  afterEach(() => vi.restoreAllMocks());

  it("asks DNS itself, never the lookup that shares Node's four threads", async () => {
    const threads = vi.spyOn(dns.promises, "lookup");
    const port = await serve((_req, res) => res.end("ok"));
    answers(["127.0.0.1"], error("ENODATA"));
    await expect(post(port)).resolves.toEqual({ status: 200, text: "ok" });
    expect(threads).not.toHaveBeenCalled();
  });

  it("judges the IPv6 answers too", async () => {
    answers(["127.0.0.1"], ["fd00::1"]);
    await expect(post(8080)).rejects.toBeInstanceOf(DestinationNotAllowedError);
  });

  it("no address at all: the code only", async () => {
    answers(error("ENOTFOUND"), error("ENOTFOUND"));
    await expect(post(8080)).rejects.toMatchObject({ code: "ENOTFOUND", message: "ENOTFOUND" });
  });
});

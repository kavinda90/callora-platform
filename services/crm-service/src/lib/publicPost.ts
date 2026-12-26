/**
 * POST to a URL a tenant supplied, without letting it reach an internal address.
 *
 * - only https (http too when NODE_ENV is "development"), no credentials in the
 *   URL, and no port below 1024 other than the scheme's own;
 * - every address the name resolves to must be public, and the connection gets
 *   exactly the addresses that were checked;
 * - redirects are not followed, no connection is reused, no environment proxy;
 * - one time limit for the whole exchange, and only the start of the answer is read.
 *
 * Errors carry a code only, never the URL, an address or the answer.
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";

const ANSWER_TEXT_MAX = 1000;
/** Bytes taken off the wire at most, so a compressed answer that yields no text ends too. */
const ANSWER_BYTES_MAX = 64 * 1024;
const TIMEOUT_MS = 10_000;

export interface PublicPostRequest {
  headers: Record<string, string>;
  body: string;
}

export interface PublicPostResponse {
  status: number;
  /** The first 1000 characters; empty for a redirect or an unknown encoding. */
  text: string;
}

export class DestinationNotAllowedError extends Error {
  readonly code = "DESTINATION_NOT_ALLOWED";
  constructor() {
    super("destination not allowed");
    this.name = "DestinationNotAllowedError";
  }
}

export class PublicPostError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "PublicPostError";
  }
}

const blocked4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  blocked4.addSubnet(network, prefix, "ipv4");
}

// IPv6 is the other way round: only global unicast, minus its special ranges.
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const blocked6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  blocked6.addSubnet(network, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  if (address.includes("%")) return false;
  switch (isIP(address)) {
    case 4:
      return !blocked4.check(address, "ipv4");
    case 6:
      return global6.check(address, "ipv6") && !blocked6.check(address, "ipv6");
    default:
      return false;
  }
}

export interface PublicPostDependencies {
  resolve(hostname: string): Promise<dns.LookupAddress[]>;
  isPublic(address: string): boolean;
  isPublicName(hostname: string): boolean;
  timeoutMs: number;
}

const INTERNAL_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

/** A single label is a container or LAN name, such as "redis". */
function isPublicName(hostname: string): boolean {
  return hostname.includes(".") && !INTERNAL_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

/**
 * Asks DNS itself. `dns.lookup` holds one of Node's four threads until it is
 * answered, so four names that never answer would stop every other lookup of
 * the process (CAL-037).
 */
async function resolveApart(hostname: string): Promise<dns.LookupAddress[]> {
  const resolver = new dns.promises.Resolver({ timeout: 2_000, tries: 2 });
  // Some servers never answer for IPv6; that must not use up the request's time.
  const spare = new dns.promises.Resolver({ timeout: 1_000, tries: 1 });
  const [four, six] = await Promise.allSettled([resolver.resolve4(hostname), spare.resolve6(hostname)]);
  const addresses = [
    ...(four.status === "fulfilled" ? four.value.map((address) => ({ address, family: 4 })) : []),
    ...(six.status === "fulfilled" ? six.value.map((address) => ({ address, family: 6 })) : []),
  ];
  if (addresses.length === 0 && four.status === "rejected") throw four.reason;
  return addresses;
}

const defaults: PublicPostDependencies = {
  resolve: resolveApart,
  isPublic: isPublicAddress,
  isPublicName,
  timeoutMs: TIMEOUT_MS,
};

function checkedUrl(raw: string, { isPublic, isPublicName }: PublicPostDependencies): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DestinationNotAllowedError();
  }
  const schemeAllowed =
    url.protocol === "https:" || (url.protocol === "http:" && process.env.NODE_ENV === "development");
  // `port` is "" for the scheme's own port.
  const portAllowed = url.port === "" || Number(url.port) >= 1024;
  if (!schemeAllowed || !portAllowed || url.username !== "" || url.password !== "") {
    throw new DestinationNotAllowedError();
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  // Node never calls `lookup` for a literal address, so it is judged here.
  if (!(isIP(host) ? isPublic(host) : isPublicName(host))) throw new DestinationNotAllowedError();
  return url;
}

/** The only lookup of the request: what is checked here is what gets connected to. */
function guardedLookup({ resolve, isPublic }: PublicPostDependencies): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then(
      (addresses) => {
        if (!addresses.every((a) => isPublic(a.address))) {
          return callback(new DestinationNotAllowedError(), "", 0);
        }
        const family = options.family === 4 || options.family === 6 ? options.family : 0;
        const usable = addresses.filter((a) => family === 0 || a.family === family);
        if (usable.length === 0) return callback(new PublicPostError("ENOTFOUND"), "", 0);
        if (options.all) return callback(null, usable);
        callback(null, usable[0].address, usable[0].family);
      },
      (err: unknown) => callback(new PublicPostError(errorCode(err)), "", 0)
    );
  };
}

function errorCode(err: unknown): string {
  const code = err instanceof Error && "code" in err ? err.code : undefined;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "REQUEST_FAILED";
}

function decompressor(encoding: string): (NodeJS.ReadWriteStream & Readable) | null {
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      return null;
  }
}

export function createPublicPost(overrides: Partial<PublicPostDependencies> = {}) {
  const deps: PublicPostDependencies = { ...defaults, ...overrides };

  return async function (rawUrl: string, { headers, body }: PublicPostRequest): Promise<PublicPostResponse> {
    const url = checkedUrl(rawUrl, deps);
    const payload = Buffer.from(body);

    return new Promise<PublicPostResponse>((resolve, reject) => {
      let settled = false;
      let status: number | null = null;
      let text = "";
      let inflate: ReturnType<typeof decompressor> = null;

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.destroy();
        inflate?.destroy();
        // Once the status is here the customer has the event: what goes wrong
        // with the rest of the answer must not send it again.
        if (status !== null) {
          // Postgres can't store half of a character that the cut went through.
          resolve({ status, text: text.slice(0, ANSWER_TEXT_MAX).replace(/[\ud800-\udbff]$/, "") });
        } else {
          reject(error ?? new PublicPostError("REQUEST_FAILED"));
        }
      };

      const send = url.protocol === "https:" ? https.request : http.request;
      const req = send(url, {
        method: "POST",
        agent: false,
        lookup: guardedLookup(deps),
        // The names, values and order `fetch` sent before; only `connection` differs.
        headers: {
          host: url.host,
          connection: "close",
          ...headers,
          accept: "*/*",
          "accept-language": "*",
          "sec-fetch-mode": "cors",
          "user-agent": "node",
          "accept-encoding": "gzip, deflate",
          "content-length": String(payload.length),
        },
      });
      const timer = setTimeout(() => finish(new PublicPostError("TIMEOUT")), deps.timeoutMs);

      req.on("error", (err) =>
        finish(
          err instanceof DestinationNotAllowedError || err instanceof PublicPostError
            ? err
            : new PublicPostError(errorCode(err))
        )
      );
      // Also covers an upgrade answer, which ends the request without a response.
      req.on("close", () => {
        if (status === null) finish();
      });

      req.on("response", (res) => {
        status = res.statusCode ?? 0;
        res.on("error", () => finish());
        if (status >= 300 && status < 400) return finish();

        const encoding = (res.headers["content-encoding"] ?? "identity").trim().toLowerCase();
        inflate = encoding === "identity" ? null : decompressor(encoding);
        if (encoding !== "identity" && !inflate) return finish();

        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received >= ANSWER_BYTES_MAX) finish();
        });
        res.on("aborted", () => finish());

        const source: Readable = inflate ? res.pipe(inflate) : res;
        const decoder = new TextDecoder();
        source.on("data", (chunk: Buffer) => {
          if (settled) return;
          text += decoder.decode(chunk, { stream: true });
          if (text.length >= ANSWER_TEXT_MAX) finish();
        });
        source.on("error", () => finish());
        source.on("end", () => {
          if (settled) return;
          text += decoder.decode();
          finish();
        });
      });

      req.end(payload);
    });
  };
}

export const postPublic = createPublicPost();

/**
 * Where a request to an address someone else supplied may connect to, so that it
 * can't reach an internal one. Used for customers' webhooks (CAL-037) and for the
 * websites of leads (CAL-238).
 *
 * - no credentials in the URL, and no port below 1024 other than the scheme's own;
 * - every address the name resolves to must be public, and with `guardedLookup`
 *   the connection gets exactly the addresses that were checked.
 *
 * Don't follow a redirect without `checkedUrl` for its target, and don't reuse
 * connections. Errors carry a code only, never the URL or an address.
 */
import dns from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

export class DestinationNotAllowedError extends Error {
  readonly code = "DESTINATION_NOT_ALLOWED";
  constructor() {
    super("destination not allowed");
    this.name = "DestinationNotAllowedError";
  }
}

export class PublicRequestError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "PublicRequestError";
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

export interface DestinationChecks {
  resolve(hostname: string): Promise<dns.LookupAddress[]>;
  isPublic(address: string): boolean;
  isPublicName(hostname: string): boolean;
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

export const destinationChecks: DestinationChecks = {
  resolve: resolveApart,
  isPublic: isPublicAddress,
  isPublicName,
};

/** The URL if it may be asked, else an error. `http` only where the caller allows it. */
export function checkedUrl(raw: string, { isPublic, isPublicName }: DestinationChecks, allowHttp: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DestinationNotAllowedError();
  }
  const schemeAllowed = url.protocol === "https:" || (allowHttp && url.protocol === "http:");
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
export function guardedLookup({ resolve, isPublic }: DestinationChecks): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then(
      (addresses) => {
        if (!addresses.every((a) => isPublic(a.address))) {
          return callback(new DestinationNotAllowedError(), "", 0);
        }
        const family = options.family === 4 || options.family === 6 ? options.family : 0;
        const usable = addresses.filter((a) => family === 0 || a.family === family);
        if (usable.length === 0) return callback(new PublicRequestError("ENOTFOUND"), "", 0);
        if (options.all) return callback(null, usable);
        callback(null, usable[0].address, usable[0].family);
      },
      (err: unknown) => callback(new PublicRequestError(requestErrorCode(err)), "", 0)
    );
  };
}

export function requestErrorCode(err: unknown): string {
  const code = err instanceof Error && "code" in err ? err.code : undefined;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "REQUEST_FAILED";
}

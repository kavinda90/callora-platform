import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";

/**
 * CAL-154 — a limit on wrong passwords per account, whatever addresses they come
 * from. The per-address limit in `edge` can't see that many addresses try one account.
 *
 * An address that signed in to the account before has an allowance of its own, so
 * strangers who use up the account's can't lock its owner out. From a new address
 * the owner can reset the password, which makes that address known.
 *
 * In memory: production runs auth-service and platform-service in one process each.
 * After a restart the counts start again and no address is known.
 */
const LIMIT = 20;
const WINDOW_MS = 60 * 60 * 1000;
const KNOWN_MS = 30 * 24 * 60 * 60 * 1000;
const KNOWN_PER_ACCOUNT = 20;
/** Bounds the memory that invented account names can take. */
const MAX_COUNTS = 50_000;

/** A hash, because a caller chooses how long the name is, and we keep it. */
const nameOf = (account: string): string => createHash("sha256").update(account.trim().toLowerCase()).digest("base64");

/** An IPv6 network counts as one address: a household or phone changes the rest. */
function network(ip: string | undefined): string {
  const v = (ip ?? "").replace(/^::ffff:(?=\d+\.)/i, "").replace(/%.*$/, "");
  if (!isIPv6(v)) return v;
  const [head, tail] = v.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(zeros).fill("0"), ...right].slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":");
}

export class LoginGuard {
  private readonly counts = new Map<string, { count: number; resetAt: number }>();
  private readonly known = new Map<string, Map<string, number>>();

  /**
   * Takes one try before the password is checked, so that tries at the same moment
   * all count. False: refuse, without checking the password. The caller asks for
   * every account name, or a refusal would show which ones exist.
   */
  take(account: string, ip: string | undefined): boolean {
    const now = Date.now();
    const key = this.key(account, ip, now);
    const entry = this.counts.get(key);
    if (entry && entry.resetAt > now) {
      if (entry.count >= LIMIT) return false;
      entry.count++;
      return true;
    }
    this.counts.delete(key);
    if (this.counts.size >= MAX_COUNTS) this.makeRoom(now);
    this.counts.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }

  /** The password was right: the try doesn't count, and the address is known from now on. */
  succeeded(account: string, ip: string | undefined): void {
    const entry = this.counts.get(this.key(account, ip, Date.now()));
    if (entry && entry.count > 0) entry.count--;
    this.remember(nameOf(account), network(ip));
  }

  /**
   * The owner reset the password: this address starts afresh, and those known before
   * may be someone else's who had the old password.
   */
  ownerReset(account: string, ip: string | undefined): void {
    const name = nameOf(account);
    const address = network(ip);
    this.known.delete(name);
    this.counts.delete(JSON.stringify([name, address]));
    this.remember(name, address);
  }

  private remember(name: string, address: string): void {
    if (!address) return;
    const addresses = this.known.get(name) ?? new Map<string, number>();
    addresses.delete(address);
    addresses.set(address, Date.now() + KNOWN_MS);
    if (addresses.size > KNOWN_PER_ACCOUNT) addresses.delete(addresses.keys().next().value as string);
    this.known.set(name, addresses);
  }

  reset(): void {
    this.counts.clear();
    this.known.clear();
  }

  private key(account: string, ip: string | undefined, now: number): string {
    const name = nameOf(account);
    const address = network(ip);
    const until = this.known.get(name)?.get(address);
    return JSON.stringify(until !== undefined && until > now ? [name, address] : [name]);
  }

  private makeRoom(now: number): void {
    for (const [key, { resetAt }] of this.counts) if (resetAt <= now) this.counts.delete(key);
    // Still full: the accounts tried least go first, never one that reached its limit
    // while there are others.
    if (this.counts.size < MAX_COUNTS) return;
    const byCount = [...this.counts].sort((a, b) => a[1].count - b[1].count);
    for (const [key] of byCount.slice(0, MAX_COUNTS / 10)) this.counts.delete(key);
  }
}

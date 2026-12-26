/**
 * What Resend says about a sender domain, and what we do with it (CAL-126).
 * Both verify routes and the daily job use this.
 *
 * The status and DNS flags come from reading the domain, never from the reply to
 * the verify call, which holds only an ID. A read that fails, times out or isn't
 * a domain throws, and nothing is written.
 */
import { z } from "zod";
import { logger } from "@callora/shared";
import {
  changeDomain,
  cooldownEnd,
  isVerified,
  MIN_REPUTATION,
  type DomainRead,
  type DomainStatus,
} from "./domainStatus.js";
import { getResendDomain, verifyResendDomain, ResendError } from "./resendClient.js";
import { describeVendorError } from "./vendorError.js";

const domainSchema = z.object({
  status: z.string().min(1),
  records: z.array(z.object({ record: z.string(), status: z.string().optional() }).passthrough()),
});

/** "gone": Resend has no domain with this ID. */
export type RemoteDomain = z.infer<typeof domainSchema> | "gone";

export type CheckedDomain = DomainRead & { warmupStartedAt: Date | null; reputationScore: number };

export type VerifyOutcome = "verified" | "waiting" | "gone" | "cooldown" | "suspended";

/** Only a 404 means gone. Every other failure throws. */
export async function readDomain(resendDomainId: string): Promise<RemoteDomain> {
  let answer: unknown;
  try {
    answer = await getResendDomain(resendDomainId);
  } catch (err) {
    if (err instanceof ResendError && err.status === 404) return "gone";
    throw err;
  }
  return domainSchema.parse(answer);
}

/**
 * The three flags are all true only when Resend says "verified": it lists no
 * DMARC record, so `dmarcVerified` stands for its overall answer.
 */
function flagsOf(remote: RemoteDomain) {
  if (remote !== "gone" && remote.status === "verified") {
    return { spfVerified: true, dkimVerified: true, dmarcVerified: true };
  }
  const passed = (kind: "SPF" | "DKIM") => {
    const records = remote === "gone" ? [] : remote.records.filter((r) => r.record === kind);
    return records.length > 0 && records.every((r) => r.status === "verified");
  };
  return { spfVerified: passed("SPF"), dkimVerified: passed("DKIM"), dmarcVerified: false };
}

/**
 * Store what a read found, if the domain still has the status in `row` and no
 * read started after `readAt` was stored. A domain that is cooling down or
 * suspended gets the flags and the check time only.
 *
 * Complaints don't stop a domain that isn't verified. If they took its score too
 * low, it starts with the cooldown it would have had.
 */
export async function applyDomainRead(
  row: CheckedDomain,
  remote: RemoteDomain,
  readAt: Date,
  by: "customer" | "operator" | "job",
  userId?: string,
): Promise<void> {
  const flags = flagsOf(remote);
  const data: Record<string, unknown> = { ...flags, lastVerifiedAt: readAt };
  const where: Record<string, unknown> = {
    OR: [{ lastVerifiedAt: null }, { lastVerifiedAt: { lte: readAt } }],
  };
  let to: DomainStatus = row.status;
  if (row.status !== "COOLDOWN" && row.status !== "SUSPENDED") {
    if (!isVerified(flags)) {
      to = "VERIFYING";
    } else if (row.status === "PENDING_DNS" || row.status === "VERIFYING") {
      if (row.reputationScore < MIN_REPUTATION) {
        to = "COOLDOWN";
        data.cooldownUntil = cooldownEnd(null, new Date());
      } else {
        to = "WARMING";
        // A penalty saved since the row was read: the next check decides.
        where.reputationScore = { gte: MIN_REPUTATION };
      }
      if (!row.warmupStartedAt) data.warmupStartedAt = new Date();
    }
  }
  await changeDomain(row, to, data, by, { userId, where });
}

/**
 * One press of the verify button, at most three Resend requests. A domain that
 * already reads "verified" isn't asked to verify again. Returns null, having
 * written nothing, if Resend can't be asked or read.
 */
export async function verifyNow(
  row: CheckedDomain & { resendDomainId: string },
  by: "customer" | "operator",
  userId?: string,
): Promise<{ gone: boolean; dnsRecords: unknown[] } | null> {
  let remote: RemoteDomain;
  let readAt = new Date();
  try {
    remote = await readDomain(row.resendDomainId);
    if (remote !== "gone" && remote.status !== "verified") {
      await verifyResendDomain(row.resendDomainId);
      readAt = new Date();
      remote = await readDomain(row.resendDomainId);
    }
  } catch (err) {
    logger.warn(
      { domainId: row.id, err: describeVendorError(err) },
      "[domain-check] verify failed",
    );
    return null;
  }
  await applyDomainRead(row, remote, readAt, by, userId);
  return remote === "gone"
    ? { gone: true, dnsRecords: [] }
    : { gone: false, dnsRecords: remote.records };
}

/** What to tell the person who pressed verify, from the row as it is now. */
export function verifyOutcome(
  row: DomainRead & Parameters<typeof isVerified>[0],
  gone: boolean,
): VerifyOutcome {
  if (row.status === "SUSPENDED") return "suspended";
  if (row.status === "COOLDOWN") return "cooldown";
  const sends = row.status === "WARMING" || row.status === "ACTIVE";
  if (sends && isVerified(row)) return "verified";
  return gone ? "gone" : "waiting";
}

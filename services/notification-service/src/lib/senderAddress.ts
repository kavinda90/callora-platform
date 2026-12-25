import { prisma } from "@callora/shared";
import { VERIFIED } from "./domainStatus.js";

/**
 * Who may send as whom (CAL-119). All customers' domains are registered in one
 * Resend account, so Resend itself accepts mail "from" any of them.
 */

/** The statuses that send. The DNS flags must be true as well. */
const SENDING = ["WARMING", "ACTIVE"] as const;

/**
 * True when the address is at a domain the organisation registered, exactly: a
 * subdomain is another domain. `verified` also requires it to be ready to send.
 */
export async function ownsSenderAddress(
  organizationId: string,
  address: string,
  { verified }: { verified: boolean },
): Promise<boolean> {
  // One plain address, nothing that could be read as a second one.
  const match = /^[^\s<>"(),:;@\\[\]]+@([a-z0-9.-]+)$/i.exec(address);
  if (!match) return false;
  const domain = await prisma.coldEmailDomain.findFirst({
    where: {
      domain: match[1].toLowerCase(),
      organizationId,
      ...(verified ? { status: { in: [...SENDING] }, ...VERIFIED } : {}),
    },
    select: { id: true },
  });
  return domain !== null;
}

/**
 * The From header. Customers choose the name, and many phones show only that, so
 * it must not hold or look like an address: `Bank <help@bank.com>` as a name
 * would. Removed: address characters and their lookalikes, encoded words
 * (`=?utf-8?q?..?=`), control, invisible and text-direction characters.
 */
export function formatFrom(name: string, address: string): string {
  const clean = name
    .replace(/\p{Cc}/gu, " ")
    .replace(/\p{C}/gu, "")
    .replace(/./gsu, (c) => (/[<>@"\\]/.test(c.normalize("NFKC")) ? " " : c))
    .replace(/=\?+/g, "=")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return address;
  return /[(),:;[\]]/.test(clean) ? `"${clean}" <${address}>` : `${clean} <${address}>`;
}

import { prisma } from "@callora/shared";

/**
 * Who may send as whom (CAL-119). All customers' domains are registered in one
 * Resend account, so Resend itself accepts mail "from" any of them.
 */

/** Statuses that a domain only gets after its DNS records were verified. */
const VERIFIED = ["WARMING", "ACTIVE"] as const;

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
      ...(verified ? { status: { in: [...VERIFIED] } } : {}),
    },
    select: { id: true },
  });
  return domain !== null;
}

/**
 * The From header. Customers choose the name, so it must not be able to hold an
 * address of its own: `Bank <help@bank.com>` as a name would.
 */
export function formatFrom(name: string, address: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[<>"\\\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return address;
  return /[(),:;@[\]]/.test(clean) ? `"${clean}" <${address}>` : `${clean} <${address}>`;
}

/**
 * CAL-091: paid top-ups without credit, double charges and unfinished attempts.
 * For an operator, inside the io container:
 *
 *   node services/billing-service/dist/scripts/topupReport.js
 *
 * Changes nothing: Stripe is only listed, and our tables only read (reading the
 * Stripe key is logged, as always). Prints ids, amounts and dates only.
 */
import type Stripe from "stripe";
import { prisma } from "@callora/shared";
import { ensureStripe, stripeErrorForLog } from "../services/stripe.js";
import { REFUND_KIND, TOPUP_KIND } from "../lib/credits.js";

const PENDING_AFTER_MS = 24 * 60 * 60 * 1000;
const DOUBLE_WITHIN_S = 60 * 60;

interface Payment {
  intent: Stripe.PaymentIntent;
  marks: string[];
  /** In total, says Stripe. */
  refunded: number;
}

/** What we have recorded for one organisation's payments. */
async function check(organizationId: string, payments: Payment[]): Promise<void> {
  const [rows, audits, ledger] = await Promise.all([
    prisma.creditTransaction.findMany({
      where: { organizationId, kind: { in: [TOPUP_KIND.paid, REFUND_KIND] } },
      select: { ref: true, kind: true, amountCents: true },
    }),
    prisma.auditLog.findMany({
      where: { organizationId, action: "credits.topup" },
      select: { metadata: true },
    }),
    prisma.creditLedger.findUnique({ where: { organizationId }, select: { lifetimeAddedCents: true } }),
  ]);
  const credited = new Set<string | null>();
  const takenOff = new Map<string | null, number>();
  for (const r of rows as { ref: string | null; kind: string; amountCents: number }[]) {
    if (r.kind === TOPUP_KIND.paid) credited.add(r.ref);
    else takenOff.set(r.ref, (takenOff.get(r.ref) ?? 0) - r.amountCents);
  }
  const audited = new Set(
    audits.map((a: { metadata: unknown }) => (a.metadata as { paymentIntentId?: string } | null)?.paymentIntentId)
  );
  const paid = payments.reduce((sum, p) => sum + p.intent.amount_received, 0);
  // The old audit write could fail on its own, so the totals are compared too.
  const short = paid > (ledger?.lifetimeAddedCents ?? 0);

  for (const p of payments) {
    // A refund whose event never arrived, or one that failed later (CAL-235).
    const difference = credited.has(p.intent.id) ? p.refunded - (takenOff.get(p.intent.id) ?? 0) : 0;
    if (difference > 0) p.marks.push(`CREDIT NOT TAKEN OFF ${difference}`);
    if (difference < 0) p.marks.push(`TOO MUCH TAKEN OFF ${-difference}`);
    if (p.intent.metadata.topupId) {
      if (!credited.has(p.intent.id)) p.marks.push("NOT CREDITED");
    } else if (!audited.has(p.intent.id)) {
      p.marks.push(short ? "NOT CREDITED" : "CHECK");
    }
  }

  const old = payments.filter((p) => !p.intent.metadata.topupId).sort((a, b) => a.intent.created - b.intent.created);
  const twice = new Set<Payment>();
  for (let i = 1; i < old.length; i++) {
    if (old[i].intent.created - old[i - 1].intent.created <= DOUBLE_WITHIN_S) twice.add(old[i - 1]).add(old[i]);
  }
  for (const p of payments) {
    const id = p.intent.metadata.topupId;
    if (id && payments.some((q) => q !== p && q.intent.metadata.topupId === id)) twice.add(p);
  }
  for (const p of twice) p.marks.push("POSSIBLE DOUBLE CHARGE");
}

export async function buildTopupReport(now = Date.now()): Promise<string[]> {
  const stripe = await ensureStripe();
  const byOrg = new Map<string, Payment[]>();
  const list = stripe.paymentIntents.list({ limit: 100, expand: ["data.latest_charge"] });
  for await (const intent of list) {
    const { kind, organizationId } = intent.metadata ?? {};
    if (kind !== "credits-topup" || !organizationId || intent.status !== "succeeded") continue;
    const charge = typeof intent.latest_charge === "object" ? intent.latest_charge : null;
    const marks: string[] = [];
    if (charge?.amount_refunded) marks.push(`REFUNDED ${charge.amount_refunded}`);
    if (charge?.disputed) marks.push("DISPUTED");
    const payments = byOrg.get(organizationId) ?? [];
    byOrg.set(organizationId, payments.concat({ intent, marks, refunded: charge?.amount_refunded ?? 0 }));
  }

  const lines: string[] = [];
  let count = 0;
  for (const [organizationId, payments] of byOrg) {
    await check(organizationId, payments);
    count += payments.length;
    for (const { intent, marks } of payments) {
      if (marks.length === 0) continue;
      const date = new Date(intent.created * 1000).toISOString();
      lines.push(`${marks.join(", ")} | ${organizationId} | ${intent.id} | ${intent.amount_received} ${intent.currency} | ${date}`);
    }
  }

  const unfinished = await prisma.creditTransaction.findMany({
    where: { kind: TOPUP_KIND.pending, createdAt: { lt: new Date(now - PENDING_AFTER_MS) } },
    select: { id: true, organizationId: true, createdAt: true, metadata: true },
    orderBy: { createdAt: "asc" },
  });
  for (const row of unfinished) {
    const amount = (row.metadata as { amountCents?: number } | null)?.amountCents;
    lines.push(`UNFINISHED | ${row.organizationId} | ${row.id} | ${amount} usd | ${row.createdAt.toISOString()}`);
  }

  lines.push(`Checked ${count} paid top-ups; ${unfinished.length} unfinished attempts over 24 hours. Amounts are in cents.`);
  return lines;
}

if (require.main === module) {
  buildTopupReport().then(
    (lines) => process.stdout.write(`${lines.join("\n")}\n`, () => process.exit(0)),
    (err) => {
      console.error("[billing] top-up report failed:", stripeErrorForLog(err));
      process.exit(1);
    }
  );
}

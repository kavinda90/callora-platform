/**
 * Creates the plans on a new database (CAL-252). Sign-up needs FREE.
 * An existing plan is left as it is: change it on the admin pages.
 *
 *   node services/platform-service/dist/seed/plans.js --starter price_… --pro price_…
 *
 * No Enterprise: every plan in the table is offered to all customers on the billing page.
 */
import { parseArgs } from "node:util";
import { prisma } from "@callora/shared";
import { writeAuditOrThrow } from "../lib/audit.js";

const PLANS = [
  { tier: "FREE", name: "Free", priceCents: 0, monthlyCallQuota: 25, monthlyLeadQuota: 50, seatLimit: 1 },
  { tier: "STARTER", name: "Starter", priceCents: 9900, monthlyCallQuota: 500, monthlyLeadQuota: 1000, seatLimit: 3 },
  { tier: "PRO", name: "Pro", priceCents: 29900, monthlyCallQuota: 2000, monthlyLeadQuota: 5000, seatLimit: 10 },
] as const;

/** Creates the missing plans, all or none, and says what it did with each. */
export async function seedPlans(args: string[]): Promise<string[]> {
  const { values } = parseArgs({ args, options: { starter: { type: "string" }, pro: { type: "string" } } });
  const prices = { FREE: "no-price-free", STARTER: values.starter, PRO: values.pro };

  return prisma.$transaction(async (tx: Pick<typeof prisma, "plan" | "auditLog">) => {
    const done: string[] = [];
    for (const plan of PLANS) {
      if (await tx.plan.findUnique({ where: { tier: plan.tier } })) {
        done.push(`${plan.name}: already there, not changed`);
        continue;
      }
      const stripePriceId = prices[plan.tier];
      if (!stripePriceId || (plan.tier !== "FREE" && !/^price_\w+$/.test(stripePriceId))) {
        throw new Error(`Give the Stripe price of ${plan.name}: --${plan.tier.toLowerCase()} price_…`);
      }
      await tx.plan.create({ data: { ...plan, stripePriceId } });
      await writeAuditOrThrow(tx, {
        actorType: "SYSTEM",
        actorId: "seed:plans",
        action: "plan_created",
        target: plan.tier,
        metadata: { ...plan, stripePriceId },
      });
      done.push(`${plan.name}: created`);
    }
    return done;
  });
}

if (require.main === module) {
  seedPlans(process.argv.slice(2))
    .then((done) => console.log(done.join("\n")))
    .catch((err: unknown) => {
      console.error(`Nothing was changed. ${err instanceof Error ? err.message : "Unknown error"}`);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

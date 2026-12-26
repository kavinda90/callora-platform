/**
 * Stripe client for the GDPR export, which lists the tenant's invoices. Without a
 * key it throws, and the export records the error in `billingHistory._error`.
 * Cancelling a subscription is billing-service's job (services/orgDeletion.ts).
 */
import Stripe from "stripe";
import { getServiceSecret } from "../config.js";

/** A new client each time: the key is cached for 60 seconds, so a rotation takes effect. */
export async function getStripe(): Promise<Stripe> {
  return new Stripe(await getServiceSecret("STRIPE_SECRET_KEY"), { apiVersion: "2024-06-20" as never });
}

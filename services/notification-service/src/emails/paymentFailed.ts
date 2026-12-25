import { composeEmail, section, eyebrow, h1, bodyText, ctaButton, escapeHtml, E } from "./_layout.js";

/** CAL-143: only for an overdue organisation, whose dashboard shows what it owes. */
export function paymentFailedEmail(name: string, billingUrl: string): { subject: string; html: string } {
  const safeName = (name && name.trim()) || "there";
  return {
    subject: "Your Callora payment didn't go through",
    html: composeEmail({
      preheader: "Your campaigns and calls are paused until the invoice is paid.",
      content: section(`
        ${eyebrow("Payment overdue", E.warning)}
        ${h1(`Hi ${escapeHtml(safeName)}, we couldn't collect your payment.`)}
        ${bodyText("Your campaigns, calls and emails to leads are paused until the invoice is paid. Your data is safe.")}
        ${bodyText("Sign in to see what is open and pay it on Stripe's secure page.")}
        <div style="text-align:center; margin-top:24px;">${ctaButton("See the open invoice →", escapeHtml(billingUrl))}</div>
        ${bodyText("If you have paid in the meantime, you can ignore this email.", E.ink500)}
      `),
      transactionalNote: "You get this email because you manage your organisation's Callora account.",
    }),
  };
}

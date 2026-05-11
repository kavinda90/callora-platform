import {
  APP_URL,
  composeEmail,
  section,
  eyebrow,
  h1,
  bodyText,
  ctaButton,
  divider,
  highlightBox,
  escapeHtml,
  E,
} from "./_layout.js";

export function welcomeEmail(
  name: string,
  orgName: string,
  trialEndDate: Date | null,
): { subject: string; html: string } {
  const safeName = (name && name.trim()) || "there";
  const safeOrg = (orgName && orgName.trim()) || "your workspace";
  const formattedDate = trialEndDate
    ? new Date(trialEndDate).toLocaleDateString("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric",
      })
    : "the end of your trial";

  const step = (n: number, title: string, desc: string) => `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-top:14px;">
      <tr>
        <td style="width:32px; vertical-align:top; padding-top:2px;">
          <div style="width:26px; height:26px; border-radius:13px; background:${E.red}; color:#ffffff; font-family:${E.font}; font-weight:700; font-size:13px; text-align:center; line-height:26px;">${n}</div>
        </td>
        <td style="padding-left:14px; vertical-align:top;">
          <div style="font-family:${E.font}; font-weight:700; font-size:15px; color:${E.ink};">${title}</div>
          <div style="font-family:${E.font}; font-size:14px; line-height:1.6; color:${E.ink700}; margin-top:2px;">${desc}</div>
        </td>
      </tr>
    </table>
  `;

  const content = section(`
    ${eyebrow("Welcome to Callora")}
    ${h1(`The voice of <span style="color:${E.red};">connection</span> is yours, ${escapeHtml(safeName)}.`)}
    ${bodyText(
      `<strong>${escapeHtml(safeOrg)}</strong> is live on Callora. Your AI sales rep is ready — here's how to book your first meeting this week.`,
    )}
    <div style="margin-top:8px;">
      ${step(1, "Pick a starter campaign", "Choose a template (local services, SaaS outbound, real estate) or start blank.")}
      ${step(2, "Run a sandbox call", "Test end-to-end with synthetic leads — no credits used. Feel the product before you spend.")}
      ${step(3, "Go live when you're ready", "Add a payment method and provision a number to start dialing real prospects.")}
    </div>
    ${highlightBox(`Your free trial runs through <strong>${escapeHtml(formattedDate)}</strong>. No credit card required to explore — sandbox mode is on by default.`)}
    <div style="text-align:center; margin-top:24px;">
      ${ctaButton("Open your dashboard →", `${APP_URL}/dashboard`)}
    </div>
    ${divider()}
    ${eyebrow("Questions?", E.ink500)}
    ${bodyText("Reply to this email — we're a small team and we actually read these.", E.ink600)}
  `);

  return {
    subject: `Welcome to Callora, ${safeName}`,
    html: composeEmail({
      preheader: `${safeOrg} is ready. Here's how to book your first meeting this week.`,
      content,
      includeUnsubscribe: true,
    }),
  };
}

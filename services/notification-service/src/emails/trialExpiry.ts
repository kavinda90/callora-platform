import {
  composeEmail,
  section,
  eyebrow,
  h1,
  bodyText,
  ctaButton,
  divider,
  highlightBox,
  quoteBlock,
  escapeHtml,
  E,
} from "./_layout.js";

export function trialExpiryEmail(
  name: string,
  daysLeft: number,
  upgradeUrl: string,
): { subject: string; html: string } {
  const safeName = (name && name.trim()) || "there";
  const dayWord = daysLeft === 1 ? "day" : "days";

  const subject =
    daysLeft === 1
      ? "Your Callora trial ends tomorrow"
      : `${daysLeft} days left in your Callora trial`;

  const loss = (title: string, desc: string) => `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-top:12px;">
      <tr>
        <td style="width:26px; vertical-align:top; padding-top:3px;">
          <div style="width:18px; height:18px; border-radius:50%; background:${E.ink50}; border:1px solid ${E.ink200}; color:${E.ink600}; font-family:${E.font}; font-weight:700; font-size:11px; text-align:center; line-height:18px;">&times;</div>
        </td>
        <td style="padding-left:12px; vertical-align:top;">
          <div style="font-family:${E.font}; font-weight:700; font-size:14px; color:${E.ink};">${title}</div>
          <div style="font-family:${E.font}; font-size:13.5px; line-height:1.6; color:${E.ink700}; margin-top:2px;">${desc}</div>
        </td>
      </tr>
    </table>
  `;

  const content = section(`
    ${eyebrow(`${daysLeft} ${dayWord} left in your trial`, E.warning)}
    ${h1(`Don't lose your momentum, ${escapeHtml(safeName)}.`)}
    ${bodyText(
      "Your Callora trial is almost over. Pick a plan today and you keep every transcript, recording, and campaign — no data lost.",
    )}
    <div style="margin-top:14px;">
      ${loss("AI outbound calling", "Active and scheduled campaigns will be paused immediately.")}
      ${loss("Lead discovery & qualification", "Prospect sourcing and AI scoring stop on day 0.")}
      ${loss("Call transcripts & history", "Existing data is safe, but new calls won't be logged.")}
    </div>
    ${highlightBox("Plans start at <strong>$49/month</strong>. No setup fees. Cancel anytime.")}
    <div style="text-align:center; margin-top:24px;">${ctaButton("Choose your plan →", upgradeUrl)}</div>
    ${divider()}
    ${quoteBlock(
      "We replaced four tools with Callora and answered 38% more calls in the first month.",
      "Maya R., Head of Ops · Northbridge",
    )}
  `);

  return {
    subject,
    html: composeEmail({
      preheader: `${daysLeft} ${dayWord} left — pick a plan to keep your data and campaigns.`,
      content,
      includeUnsubscribe: true,
    }),
  };
}

import {
  composeEmail,
  section,
  eyebrow,
  h1,
  bodyText,
  ctaButton,
  divider,
  escapeHtml,
  E,
} from "./_layout.js";

export function qualifiedLeadEmail(
  adminName: string,
  lead: { businessName: string; phone: string; interestScore: number },
  campaignName: string,
  leadUrl: string,
  /** Only for a call that was judged late (CAL-287). */
  calledAt: Date | null = null,
): { subject: string; html: string } {
  const safeName = (adminName && adminName.trim()) || "there";
  const safeBiz = escapeHtml(lead.businessName);
  const safePhone = escapeHtml(lead.phone);
  const safeCampaign = escapeHtml(campaignName);
  const score = Math.max(1, Math.min(10, Math.round(lead.interestScore) || 1));
  const initials = (lead.businessName || "??")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");

  const day = calledAt && !Number.isNaN(calledAt.getTime())
    ? new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", timeZone: "UTC" }).format(calledAt)
    : null;
  const qualified = day ? "qualified" : "just qualified";

  const content = section(`
    ${eyebrow(day ? `Qualified lead · called on ${day}` : "Hot lead · respond now", E.red)}
    ${h1(`<span style="color:${E.red};">${safeBiz}</span> ${qualified}.`)}
    ${bodyText(
      `Hi ${escapeHtml(safeName)} — your AI caller scored this lead at <strong>${score}/10</strong> during the <strong>${safeCampaign}</strong> campaign. ${day ? `The call was on ${day}. It is judged only now, because no AI usage was left or the AI couldn't be reached.` : "Strike while it's hot."}`,
    )}

    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:#ffffff; border:2px solid ${E.red}; border-radius:12px; margin-top:22px;">
      <tr>
        <td style="padding:18px; vertical-align:middle; width:64px;">
          <div style="width:48px; height:48px; border-radius:50%; background:${E.red50}; color:${E.red600}; font-family:${E.font}; font-weight:700; font-size:16px; text-align:center; line-height:48px;">${escapeHtml(initials)}</div>
        </td>
        <td style="padding:18px 0; vertical-align:middle;">
          <div style="font-family:${E.font}; font-weight:700; font-size:16px; color:${E.ink};">${safeBiz}</div>
          <div style="font-family:${E.mono}; font-size:12px; color:${E.ink600}; margin-top:3px;">${safePhone} &middot; ${safeCampaign}</div>
        </td>
        <td style="padding:18px; vertical-align:middle; text-align:right; width:72px;">
          <div style="font-family:${E.font}; font-weight:700; font-size:24px; color:${E.red}; line-height:1;">${score}</div>
          <div style="font-family:${E.mono}; font-size:9px; color:${E.ink500}; letter-spacing:0.1em; text-transform:uppercase; margin-top:4px;">Intent</div>
        </td>
      </tr>
    </table>

    <div style="margin-top:22px;">${ctaButton("Open the campaign →", leadUrl)}</div>
    ${divider()}
    ${bodyText(
      `You get this email because the AI marked the lead as qualified after a call. It can be wrong: read the transcript before you act on it.`,
      E.ink600,
    )}
  `);

  return {
    subject: `🔥 ${lead.businessName} ${qualified} (${score}/10)`,
    html: composeEmail({
      preheader: `${lead.businessName} scored ${score}/10. The transcript is in the campaign.`,
      content,
      includeUnsubscribe: true,
    }),
  };
}

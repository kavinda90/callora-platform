import { composeEmail, section, eyebrow, h1, bodyText, ctaButton, highlightBox, divider, escapeHtml, E } from "./_layout.js";

/**
 * Goes to an address nobody has proved, so the only text from the customer is the
 * inviter's own verified address: no names and no message (CAL-145, D-032).
 */
export function teamInvitationEmail(data: { inviterEmail: string; acceptUrl: string }): { subject: string; html: string } {
  const { inviterEmail, acceptUrl } = data;
  const content = section(`
    ${eyebrow("Team invitation")}
    ${h1("Join your team on Callora.")}
    ${bodyText(`<strong>${escapeHtml(inviterEmail)}</strong> has invited you to join their team on Callora.`)}
    <div style="margin-top:22px;">${ctaButton("See the invitation →", acceptUrl)}</div>
    ${highlightBox("This link is valid for <strong>7 days</strong> and can only be used once.")}
    ${divider()}
    ${eyebrow("Or copy this link", E.ink500)}
    <div style="font-family:${E.mono}; font-size:12px; color:${E.ink700}; word-break:break-all; margin-top:8px; line-height:1.6;">${escapeHtml(acceptUrl)}</div>
    ${bodyText("If you don't expect this, ignore this email: no account is created.", E.ink600)}
  `);
  return {
    subject: "You're invited to a team on Callora",
    html: composeEmail({ preheader: "See the invitation. The link is valid for 7 days.", content, includeUnsubscribe: false }),
  };
}

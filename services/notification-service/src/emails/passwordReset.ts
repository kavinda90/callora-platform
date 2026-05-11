import {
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

export function passwordResetEmail(
  name: string,
  resetUrl: string,
): { subject: string; html: string } {
  const safeName = (name && name.trim()) || "there";

  const content = section(`
    ${eyebrow("Security")}
    ${h1("Reset your password.")}
    ${bodyText(
      `Hi ${escapeHtml(safeName)}, we received a request to reset your Callora password. Click the button below to set a new one — this link is valid for <strong>1 hour</strong> and can only be used once.`,
    )}
    <div style="margin-top:22px;">${ctaButton("Reset password →", resetUrl)}</div>
    ${highlightBox(
      "Didn't request this? You can safely ignore this email — your password will not change and no one can sign in with the link.",
    )}
    ${divider()}
    ${eyebrow("Or copy this link", E.ink500)}
    <div style="font-family:${E.mono}; font-size:12px; color:${E.ink700}; word-break:break-all; margin-top:8px; line-height:1.6;">${escapeHtml(resetUrl)}</div>
  `);

  return {
    subject: "Reset your Callora password",
    html: composeEmail({
      preheader: "Reset link for your Callora account. Expires in 1 hour.",
      content,
      includeUnsubscribe: false,
      transactionalNote:
        "This is a transactional security email — you cannot unsubscribe from security emails.",
    }),
  };
}

import {
  composeEmail,
  section,
  eyebrow,
  h1,
  bodyText,
  ctaButton,
  highlightBox,
  divider,
  escapeHtml,
  E,
} from "./_layout.js";

export function verifyEmail(data: {
  name?: string;
  verifyUrl: string;
}): { subject: string; html: string } {
  const safeName = (data?.name && data.name.trim()) || "there";
  const verifyUrl = data?.verifyUrl ?? "";

  const content = section(`
    ${eyebrow("Welcome to Callora")}
    ${h1(`Verify your email, <span style="color:${E.red};">${escapeHtml(safeName)}</span>.`)}
    ${bodyText("One quick click and your workspace is yours. Your first sandbox calls are free — enough to feel the product before you commit.")}
    <div style="margin-top:22px;">${ctaButton("Verify email →", verifyUrl)}</div>
    ${bodyText(
      `Or paste this link into your browser: <span style="font-family:${E.mono}; color:${E.ink700}; word-break:break-all;">${escapeHtml(verifyUrl)}</span>`,
      E.ink500,
    )}
    ${highlightBox(`This link expires in <strong>24 hours</strong>. If it expires, request a new one from the sign-in page.`)}
    ${divider()}
    ${eyebrow("If this wasn't you", E.ink500)}
    ${bodyText("You can safely ignore this email — no account will be activated.", E.ink600)}
  `);

  return {
    subject: "Verify your Callora email",
    html: composeEmail({
      preheader: "Verify your email to activate your Callora workspace.",
      content,
      includeUnsubscribe: false,
    }),
  };
}

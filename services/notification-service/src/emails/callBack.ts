import { composeEmail, section, eyebrow, h1, bodyText, ctaButton, highlightBox, divider, escapeHtml, E } from "./_layout.js";

/** To the customer's admins: their AI caller promised someone a call back (CAL-301). */
export function callBackEmail(data: {
  adminName: string;
  businessName: string;
  phone: string;
  reason: string;
  tasksUrl: string;
}): { subject: string; html: string } {
  const business = escapeHtml(data.businessName);
  const content = section(`
    ${eyebrow("Call back promised", E.red)}
    ${h1(`${business} asked for a person.`)}
    ${bodyText(`Hi ${escapeHtml(data.adminName.trim() || "there")}, during a call your AI caller told them that someone from your team will call back.`)}
    ${highlightBox(`<strong>${business}</strong>${data.phone ? `<br>${escapeHtml(data.phone)}` : ""}${data.reason ? `<br><br>What they want, as the AI understood it:<br>${escapeHtml(data.reason).replace(/\n/g, "<br>")}` : ""}`)}
    <div style="margin-top:22px;">${ctaButton("Open your tasks →", data.tasksUrl)}</div>
    ${divider()}
    ${bodyText("When you have called them, tick off the task so that nobody calls twice.", E.ink600)}
  `);
  return {
    subject: `${data.businessName} is waiting for a call back`,
    html: composeEmail({ preheader: "Your AI caller promised them a call from your team.", content, includeUnsubscribe: true }),
  };
}

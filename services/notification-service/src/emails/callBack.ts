import { composeEmail, section, eyebrow, h1, bodyText, ctaButton, highlightBox, divider, escapeHtml, E } from "./_layout.js";

/** Said by a caller, so mail programs must find nothing in it to make a link of. The task has the full text. */
const withoutLinks = (text: string) =>
  text.replace(/\b(?:https?:\/\/\S+|(?:[\w-]+\.)+[a-z]{2,}(?:[/:?#]\S*)?)/gi, "[web address removed]");

/** To the customer's admins: someone asked their AI caller for a person (CAL-301). */
export function callBackEmail(data: {
  adminName: string;
  businessName: string;
  phone: string;
  reason: string;
  tasksUrl: string;
}): { subject: string; html: string } {
  const business = escapeHtml(data.businessName);
  const content = section(`
    ${eyebrow("Please call back", E.red)}
    ${h1(`${business} asked for a person.`)}
    ${bodyText(`Hi ${escapeHtml(data.adminName.trim() || "there")}, during a call they asked your AI caller for a person. Please call them back.`)}
    ${highlightBox(`<strong>${business}</strong>${data.phone ? `<br>${escapeHtml(data.phone)}` : ""}${data.reason ? `<br><br>What they want, as the AI understood it (not checked):<br>${escapeHtml(withoutLinks(data.reason)).replace(/\n/g, "<br>")}` : ""}`)}
    <div style="margin-top:22px;">${ctaButton("Open your tasks →", data.tasksUrl)}</div>
    ${divider()}
    ${bodyText("When you have called them, tick off the task so that nobody calls twice.", E.ink600)}
  `);
  return {
    subject: `${data.businessName} asked to talk to a person`,
    html: composeEmail({ preheader: "They asked your AI caller for a person from your team.", content, includeUnsubscribe: true }),
  };
}

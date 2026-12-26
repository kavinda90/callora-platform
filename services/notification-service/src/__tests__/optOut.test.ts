/** CAL-174 — the words that decide an opt-out in an email reply, without Gemini. */
import { describe, it, expect } from "vitest";
import { asksToOptOut } from "../lib/optOut.js";

const FOOTER = `Sent by Sam.\nDon't want these? Unsubscribe.\nCallora — Redot Global, 25 Outreach Way`;
const quoted = (text: string) => text.split("\n").map((l) => `> ${l}`).join("\n");
const HEADER = "On Mon, Dec 1, 2026 at 9:00 AM Sam <sam@send.example> wrote:";

describe("an opt-out", () => {
  it.each([
    "please remove me",
    "Remove us from your list.",
    "UNSUBSCRIBE",
    "unsubscribe me please",
    "I'd like to be unsubscribed",
    "STOP",
    "Stop.",
    "please stop",
    "Please stop emailing me",
    "stop sending me these emails",
    "Stop all these emails!",
    "Quit spamming.",
    "stop contacting us",
    "do not email me again",
    "Don\u2019t contact us.",
    "never write to me again",
    "don't send me any more emails",
    "No more emails.",
    "Take me off your mailing list",
    "take my address off",
    "Can you get me off this list?",
    "I want to be removed.",
    "Please delete my email address",
    "remove my name from your records",
    "I do not wish to receive these",
    "I no longer want to hear from you",
    "opt me out",
    "leave me alone",
    "remove",
    "Not for us, thanks.\n\nPlease remove me.\nJane",
  ])("is seen in %j", (body) => {
    expect(asksToOptOut(body)).toBe(true);
  });

  it.each([
    ["above the quoted mail", `please remove me\n\n${HEADER}\n\n${quoted(FOOTER)}`],
    ["below the quoted mail", `${HEADER}\n> Would Tuesday work?\n> ${FOOTER.split("\n")[0]}\n\nNo. Remove me.`],
    ["between quoted lines", "> Would Tuesday work?\nstop emailing me\n> Sam"],
    ["above an unmarked earlier mail", `unsubscribe\n\n${HEADER}\nHello there`],
    ["in a long reply with CRLF", "Hi,\r\n\r\nstop\r\n\r\nJane"],
  ])("is seen %s", (_where, body) => {
    expect(asksToOptOut(body)).toBe(true);
  });
});

describe("not an opt-out", () => {
  it.each([
    "How much is it?",
    "Sounds good, call me Tuesday.",
    "Not interested, thanks.",
    "I am out of office until Monday.",
    "We can stop by your office on Friday.",
    "Please stop by any time.",
    "Don't send me the deck yet, let's talk first.",
    "Can the setup fee be removed?",
    "You never contacted our other branch.",
    "If you received this in error, please delete this email and any attachments.",
    "We stopped using our old vendor, so tell me more.",
  ])("%j", (body) => {
    expect(asksToOptOut(body)).toBe(false);
  });

  it.each([
    ["quote marks", `Yes, Tuesday.\n\n${HEADER}\n${quoted(`Hi Jane\n${FOOTER}`)}`],
    ["a wrapped header", `Yes.\n\nOn Mon, Dec 1, 2026 at 9:00 AM Sam\n<sam@send.example> wrote:\n\nReply "remove me" to stop.`],
    ["a header glued to the answer", `Yes.On Mon, Dec 1, 2026 Sam wrote:Unsubscribe here`],
    ["an Outlook header", "Yes.\n\nFrom: Sam <sam@send.example>\nSent: Monday\nTo: Jane\n\nstop emails? reply stop\nUnsubscribe"],
    ["an original-message line", "Yes.\n-----Original Message-----\nUnsubscribe"],
    ["our footer with nothing marking it", `Yes, Tuesday.\n\n${FOOTER}`],
    ["our footer with a link", "Yes.\nDon\u2019t want these? Unsubscribe <https://api.example/api/email/unsubscribe?t=x>."],
    ["our footer with a wrapped quote mark", "Yes.\n> Don't want these?\nUnsubscribe"],
    ["our link alone", "Yes. https://api.example/api/email/unsubscribe?t=abc"],
    ["only quoted text", quoted(`Reply stop to opt out.\n${FOOTER}`)],
  ])("with %s", (_what, body) => {
    expect(asksToOptOut(body)).toBe(false);
  });

  it("answers at once for a large body", () => {
    const started = Date.now();
    asksToOptOut("On 1 ".repeat(200_000) + "From:".repeat(50_000));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

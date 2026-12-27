/**
 * CAL-031 — the text of a received email, one email at a time: this process also
 * carries live calls, and a mail may be 5 MB.
 */
import { getReceivedEmail } from "./resendClient.js";
import { htmlToText } from "./htmlToText.js";
import { cutText } from "./mergeTags.js";

/** Twice what the opt-out words and Gemini read. */
const MAX_TEXT_CHARS = 100_000;
const GAP_MS = 500;
/** Longer than this and Resend is told to come back. */
const MAX_WAIT_MS = 5_000;

let last: Promise<void> = Promise.resolve();

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function readReceivedText(emailId: unknown): Promise<string> {
  const before = last;
  let free = () => {};
  const mine = new Promise<void>((resolve) => (free = resolve));
  last = before.then(() => mine);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), MAX_WAIT_MS)));
  try {
    if ((await Promise.race([before, late])) === "late") {
      free();
      throw new Error("too many replies at once");
    }
  } finally {
    clearTimeout(timer);
  }
  try {
    const { text, html } = await getReceivedEmail(emailId);
    return cutText(text.trim() ? text : htmlToText(html), MAX_TEXT_CHARS);
  } finally {
    void pause(GAP_MS).then(free);
  }
}

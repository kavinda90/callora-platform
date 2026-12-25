/**
 * CAL-165 — what came out of a call, judged from words until a model does it.
 * A refusal is looked for before interest ("not interested" contains
 * "interested"), only in what the person said and in the summary, not in our
 * assistant's own lines. A meeting counts only if one was really booked.
 */

const OPT_OUT =
  /\b(stop (calling|contacting)|(don't|do not|never) (call|contact)|(not|never) (to )?be (called|contacted)|remove (me|us|my|our)|take (me|us) off|unsubscribe|do-?not-?call)\b/;
const REFUSAL =
  /(\bnot|n't|\bnever|\bno longer|\bnobody)\s+(\w+\s+){0,3}interested\b|\b(uninterested|disinterested|no interest|not for (me|us)|declined|don't need)\b/;
const INTEREST =
  /\b(interested|book(ed|ing)?|schedul(e|ed|ing)|meet(ing)?|demo|callback|call (me |us )?back|send (me |us )?(the |some |more )*(info|information|details))\b/;
const SOFT_REFUSAL = /\bno,? thank(s| you)\b/;

export type CallOutcome = "BOOKED" | "INTERESTED" | "NOT_INTERESTED" | "NO_ANSWER" | "OTHER";

/** The person's own lines of an "AI: … / User: …" transcript; all of it if unlabelled. */
function personsWords(transcript: string): string {
  const turns = transcript.split(/\n+|(?=\b(?:AI|Assistant|Bot|User|Customer):)/i);
  let theirs = true;
  return turns
    .filter((turn) => {
      const speaker = /^\s*(AI|Assistant|Bot|User|Customer):/i.exec(turn)?.[1].toLowerCase();
      if (speaker) theirs = speaker === "user" || speaker === "customer";
      return theirs;
    })
    .join("\n");
}

export function callOutcome(call: {
  status: string;
  summary: string | null;
  transcript: string | null;
  /** The call made a booking (`CalendarBooking.bookedByCallId`). */
  booked: boolean;
}): CallOutcome {
  if (call.status === "NO_ANSWER" || call.status === "VOICEMAIL") return "NO_ANSWER";
  const said = `${call.summary ?? ""}\n${personsWords(call.transcript ?? "")}`
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'");
  if (OPT_OUT.test(said)) return "NOT_INTERESTED";
  if (call.booked) return "BOOKED";
  if (REFUSAL.test(said)) return "NOT_INTERESTED";
  if (INTEREST.test(said)) return "INTERESTED";
  return SOFT_REFUSAL.test(said) ? "NOT_INTERESTED" : "OTHER";
}

/**
 * CAL-165 — what came out of a call, judged from words until a model does it.
 * A refusal is looked for before interest ("not interested" contains
 * "interested"), only in what the person said and in the summary, not in our
 * assistant's own lines. A meeting counts only if one was really booked.
 */

// Words that may stand between "don't" and "call": "don't you ever call me".
const BETWEEN =
  "(?:(?!(?:get|getting|have)\\s+your\\b)(?:to|ever|please|want|wants|wish|wishes|like|need|keep|be|being|you|me|us|any|more|further|again|receive|get|have|these|your|the|all|making|receiving|getting|with|send|sending|try|trying|fucking|bloody|damn)\\s+){0,6}";
const CONTACT =
  "(?:call(?:s|ed|ing)?|phon(?:e|es|ed|ing)|ring(?:ing)?|contact(?:ed|ing)?|text(?:s|ed|ing)?|e-?mail(?:s|ed|ing)?|messag(?:e|es|ed|ing)|bother(?:ed|ing)?|harass(?:ed|ing)?|disturb(?:ed|ing)?|dial(?:l?ed|l?ing)?)";

/** Asks not to be contacted. Errs on the side of not calling. */
export const OPT_OUT = new RegExp(
  [
    // Not "why not call me tomorrow" or "you're not bothering me".
    `(?<!\\bwhy\\s)(?<!\\byou're\\s)(?<!\\byou\\sare\\s)\\b(?:stop|quit|cease|don'?t|do\\s+not|doesn'?t|does\\s+not|not|never)\\s+${BETWEEN}${CONTACT}\\b`,
    `\\bno\\s+(?:more|further)\\s+(?:\\w+\\s+)?${CONTACT}\\b`,
    "\\b(?:remove|delete)\\s+(?:me|us)\\b",
    "\\bcan(?:'?t|not)\\s+call\\s+(?:me|us)\\b",
    "\\bplease\\s+stop\\b(?!\\s+by\\b)|^ {0,3}(?:just )?stop(?: it)?[.!]{0,3} {0,3}$",
    "\\btaken\\s+off\\b|\\b(?:be\\s+)?left\\s+alone\\b|\\bnumber\\s+(?:to\\s+)?(?:be\\s+)?(?:removed|deleted)\\b",
    "\\bremoved\\s+from\\b",
    "\\b(?:take|get)\\s+(?:(?:me|us)|(?:my|our|this)\\s+(?:\\w+\\s+){1,2})\\s*(?:off|out\\s+of)\\b",
    "\\b(?:remove|delete|lose|erase|forget)\\s+(?:my|our|this|the|their|his|her)\\s+(?:\\w+\\s+)?(?:numbers?|name|details|info|information|data)\\b",
    "\\bleave\\s+(?:me|us)\\s+alone\\b",
    "\\bopt(?:s|ed|ing)?[\\s-]+(?:me\\s+|us\\s+)?out\\b",
    "\\bunsubscribe\\b",
    "\\bdo-?not-?call\\b",
    "\\bgo\\s+away\\b",
  ].join("|"),
  "m",
);
const NEGATION = "(?:\\b(?:not|never|nobody|no\\s+longer)|\\b(?:is|are|was|were|do|does|did|wo|would)n'?t)";
const REFUSAL = new RegExp(
  [
    `${NEGATION}[\\s,]+(?:[\\w']+[\\s,]+){0,3}interested\\b`,
    "\\b(?:don'?t|do\\s+not|doesn'?t|does\\s+not|didn'?t|did\\s+not)\\s+(?:\\w+\\s+)?(?:want|need|care)\\b",
    "\\b(?:uninterested|disinterest(?:ed)?|no\\s+interest|not\\s+for\\s+(?:me|us)|not\\s+looking|declined|refused|rejected)\\b",
  ].join("|"),
);
const INTEREST =
  /\b(interested|book(ed|ing)?|schedul(e|ed|ing)|meet(ing)?|demo|callback|call\s+(me\s+|us\s+)?back|send\s+(me\s+|us\s+)?(the\s+|some\s+|more\s+)*(info|information|details))\b/;
const SOFT_REFUSAL = /\bno,?\s+thank(s|\s+you)\b/;

export type CallOutcome = "BOOKED" | "INTERESTED" | "NOT_INTERESTED" | "NO_ANSWER" | "OTHER";

const OURS = "AI|Assistant|Bot|Agent|System|Tool";
const THEIRS = "User|Customer|Human|Caller|Lead|Prospect|Person";
const LABEL = `(?:${OURS}|${THEIRS})(?:\\s*\\([^)\\n]{0,40}\\))?:`;
const TURNS = new RegExp(`\\n+|(?=\\b${LABEL})`, "i");
const SPEAKER = new RegExp(`^\\s*(?:(${OURS})|${THEIRS})(?:\\s*\\([^)\\n]{0,40}\\))?:`, "i");

/** A transcript stored as a list of turns, as labelled lines. */
function asLines(transcript: string): string {
  if (!transcript.trimStart().startsWith("[")) return transcript;
  try {
    return (JSON.parse(transcript) as Record<string, unknown>[])
      .map((turn) => {
        const words = turn.message ?? turn.content ?? turn.transcript ?? turn.text;
        const ours = new RegExp(`^(?:${OURS})$`, "i").test(String(turn.role ?? turn.speaker));
        return `${ours ? "AI" : "User"}: ${typeof words === "string" ? words : JSON.stringify(words ?? "")}`;
      })
      .join("\n");
  } catch {
    return transcript;
  }
}

/** The person's own lines of an "AI: … / User: …" transcript; all of it if unlabelled. */
export function personsWords(transcript: string): string {
  let theirs = true;
  return asLines(transcript)
    .split(TURNS)
    .filter((turn) => {
      const speaker = SPEAKER.exec(turn);
      if (speaker) theirs = !speaker[1];
      return theirs;
    })
    .map((turn) => turn.replace(SPEAKER, ""))
    .join("\n");
}

/** Lower case, with plain apostrophes: what the patterns above expect. */
const said = (summary: string | null, transcript: string | null): string =>
  `${summary ?? ""}\n${personsWords(transcript ?? "")}`.toLowerCase().replace(/[\u2018\u2019]/g, "'");

/** Whether the person asked, anywhere in the finished call, not to be contacted (CAL-096). */
export const askedToStop = (summary: string | null, transcript: string | null): boolean =>
  OPT_OUT.test(said(summary, transcript));

export function callOutcome(call: {
  status: string;
  summary: string | null;
  transcript: string | null;
  /** The call made a booking (`CalendarBooking.bookedByCallId`). */
  booked: boolean;
}): CallOutcome {
  if (call.status === "NO_ANSWER" || call.status === "VOICEMAIL") return "NO_ANSWER";
  const words = said(call.summary, call.transcript);
  if (OPT_OUT.test(words)) return "NOT_INTERESTED";
  if (call.booked) return "BOOKED";
  if (REFUSAL.test(words)) return "NOT_INTERESTED";
  if (INTEREST.test(words)) return "INTERESTED";
  return SOFT_REFUSAL.test(words) ? "NOT_INTERESTED" : "OTHER";
}

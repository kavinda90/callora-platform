/**
 * CAL-165 — what came out of a call, judged from words until a model does it.
 * A refusal is looked for before interest ("not interested" contains
 * "interested"), only in what the person said and in the summary, not in our
 * assistant's own lines. A meeting counts only if one was really booked.
 */

import { askedInFrench, clearlyAskedInFrench } from "./frenchOptOut.js";
import { declinedInFrench, interestedInFrench, refusedInFrench } from "./frenchOutcome.js";

// Words that may stand between "don't" and "call": "don't you ever call me".
const BETWEEN =
  "(?:(?!(?:get|getting|have)\\s+your\\b)(?:to|of|dare|accept|ever|please|want|wants|wish|wishes|like|need|keep|be|being|you|me|us|any|more|further|again|receive|get|have|these|your|the|all|making|receiving|getting|with|send|sending|try|trying|fucking|bloody|damn)\\s+){0,6}";
const CONTACT =
  "(?:call(?:s|ed|ing)?|phon(?:e|es|ed|ing)|ring(?:ing)?|contact(?:ed|ing)?|text(?:s|ed|ing)?|e-?mail(?:s|ed|ing)?|messag(?:e|es|ed|ing)|bother(?:ed|ing)?|harass(?:ed|ing)?|disturb(?:ed|ing)?|dial(?:l?ed|l?ing)?)";

/** Asks not to be contacted. Errs on the side of not calling. */
export const OPT_OUT = new RegExp(
  [
    // Not "why not call me tomorrow" or "you're not bothering me".
    `(?<!\\bwhy\\s)(?<!\\byou're\\s)(?<!\\byou\\sare\\s)(?!(?<=\\b(?:i'm|i\\sam)\\s)not\\s+(?:calling|phoning|ringing)\\b)\\b(?:stop|quit|cease|don'?t|do\\s+not|doesn'?t|does\\s+not|shouldn'?t|mustn'?t|not|never)\\s+${BETWEEN}${CONTACT}\\b(?!\\s+(?:it|that|the\\s+shots)\\b)`,
    `\\bno\\s+(?:more|further)\\s+(?:\\w+\\s+)?${CONTACT}\\b`,
    "\\b(?:remove|delete)\\s+(?:me|us)\\b",
    "\\bcan(?:'?t|not)\\s+(?:be\\s+)?call(?:ing)?\\s+(?:me|us|this|here)\\b",
    "\\bplease\\s+stop\\b(?!\\s+by\\b)|^ {0,3}(?:just )?stop(?: it)?[.!]{0,3} {0,3}$",
    "\\btaken\\s+off\\b|\\b(?:be\\s+)?left\\s+alone\\b|\\bnumber\\s+(?:to\\s+)?(?:be\\s+)?(?:removed|deleted)\\b",
    "\\bremoved\\s+from\\b",
    "\\b(?:take|get)\\s+(?:(?:me|us)|(?:my|our|this)\\s+(?:\\w+\\s+){1,2})\\s*(?:off|out\\s+of)\\b",
    "\\b(?:remove|delete|lose|erase|scrub|forget)\\s+(?:my|our|this|the|their|his|her)\\s+(?:\\w+\\s+)?(?:numbers?|name|details|info|information|data)\\b",
    "\\bleave\\s+(?:me|us)\\s+alone\\b",
    "\\bopt(?:s|ed|ing)?[\\s-]+(?:me\\s+|us\\s+)?out\\b",
    "\\bunsubscribe\\b",
    "\\bdo-?not-?call\\b",
    "\\bgo\\s+away\\b",
    // CAL-088: "Please, stop", "Uh, stop", "I said stop".
    "\\bplease,\\s+stop\\b(?!\\s+by\\b)|\\bstop,?\\s+please\\b|\\bi\\s+(?:said|asked\\s+you\\s+to|told\\s+you\\s+to|want\\s+you\\s+to|need\\s+you\\s+to)\\s+stop\\b(?!\\s+by\\b)|\\bend\\s+(?:these|all|your)\\s+calls\\b",
    "^ {0,3}(?:(?:uh|um|no|ok|okay|hey|just|yeah|well|oh|please)[,.]? ){1,3}stop(?: it| now| this)?[.!]{0,3} {0,3}$",
    "(?:^|[.,!?]) {0,3}no\\s+(?:calls\\b|call(?=\\s*(?:[.,!?]|$)))",
    "\\b(?:want|wanna|like|get|come)\\s+(?:to\\s+(?:be|get|come)\\s+)?off\\s+(?:of\\s+)?(?:your|this|the|that)\\s+(?:\\w+\\s+){0,2}list\\b",
    `\\brather\\s+(?:you|they)\\s+(?:didn'?t|did\\s+not|don'?t)\\s+${CONTACT}\\b`,
    "\\b(?:don'?t|do\\s+not|didn'?t|did\\s+not|never)\\s+(?:give\\s+|gave\\s+)?(?:you\\s+)?(?:my\\s+)?consent\\b",
    "\\b(?:revok|withdr[ae]w|rescind)\\w*\\s+(?:(?:my|his|her|their|our|the|any|all)\\s+){0,2}(?:consent|permission)\\b",
    "\\bcease\\s+and\\s+desist\\b|\\bcalls\\s+(?:to\\s+|must\\s+|should\\s+)?(?:cease|stop)\\b|\\bno[\\s-]+call\\s+list\\b",
    "\\bblock(?:ing|ed)?\\s+(?:you\\b|(?:this|your|my|the)\\s+(?:phone\\s+)?(?:number|calls?)\\b)",
    `\\bdiscontinue\\s+(?:\\w+\\s+){0,3}${CONTACT}\\b`,
    "\\b(?:stop|quit|don'?t|do\\s+not|not\\s+to|never)\\s+reach(?:ing)?\\s+out\\b",
    // CAL-282: "I never want to hear from you again", "never try this number again". Not "if I don't hear from you".
    "\\b(?:don'?t|do\\s+not|never|not)\\s+(?:ever\\s+)?(?:want|wanna|wish|care|like|need)\\s+(?:to\\s+)?(?:ever\\s+)?hear\\s+from\\s+(?:you|your|this|any(?:one|body|\\s+of\\s+you))\\b",
    "\\b(?:don'?t|do\\s+not|never|stop|quit)\\s+(?:ever\\s+)?(?:try(?:ing)?|us(?:e|ing)|dial(?:l?ing)?|reach(?:ing)?)\\s+(?:this|my|our)\\s+(?:\\w+\\s+)?(?:number|phone|line|cell)\\b",
    // Spanish. No word boundary next to an accent: JavaScript has none there.
    "\\bno\\s+(?:me|nos)\\s+(?:vuelvan?\\s+a\\s+)?(?:llam(?!o\\b)|molest|contact)\\w*|\\bno\\s+llam(?:e|es|en)\\b|\\bno\\s+(?:vuelvan?\\s+a\\s+llamar|llamen?\\s+m[aá]s|m[aá]s\\s+llamadas|quier\\w+\\s+(?:m[aá]s\\s+)?llamadas)",
    "\\bdej[ea]n?\\s+de\\s+(?:llamar|molestar)|\\b(?:qu[ií]t|b[oó]rr|elim[ií]n|s[aá]qu)\\w*\\s+(?:de\\s+(?:la|su)\\s+lista|mi\\s+n[uú]mero)",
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
const LINES = /\n+/;
/** Only for a transcript on one line: inside a sentence, "your agent: stop" is no label. */
const INLINE = new RegExp(`(?=\\b${LABEL})`);
/** A label we don't know, "John:", is the person: a missed opt-out is worse. */
const UNKNOWN_SPEAKER = /^\s*(?!(?:\w+day|Note|Important|Price|Option|Step|Example|Question|Answer|Summary)\b)[A-Z][A-Za-z]*(?: (?:[A-Z][a-z]+|\d+))?:/;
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
  const text = asLines(transcript).trim();
  return text
    .split(LINES.test(text) ? LINES : INLINE)
    .filter((turn) => {
      const speaker = SPEAKER.exec(turn);
      if (speaker) theirs = !speaker[1];
      else if (UNKNOWN_SPEAKER.test(turn)) theirs = true;
      return theirs;
    })
    .map((turn) => turn.replace(SPEAKER, ""))
    .join("\n");
}

/** Lower case, with plain apostrophes: what the patterns above expect. */
const said = (summary: string | null, transcript: string | null): string =>
  `${summary ?? ""}\n${personsWords(transcript ?? "")}`.toLowerCase().replace(/[\u2018\u2019]/g, "'");

const asksToStop = (words: string): boolean => OPT_OUT.test(words) || askedInFrench(words);

/** Whether the person asked, anywhere in the finished call, not to be contacted (CAL-096). */
export const askedToStop = (summary: string | null, transcript: string | null): boolean =>
  asksToStop(said(summary, transcript));

/** Words with which a sentence is about the speaker or these calls. */
const ABOUT_THEM =
  /\b(?:i|i'm|i'd|i'll|i've|me|us|my|our|stop|again|list|calls|desist|this\s+(?:number|phone|line|business|company|office|house))\b|llam|molest|lista|n[uú]mero/;
/** Clear whoever it is about: "Quit calling here", "We told you not to call", "He doesn't want to be called". */
const TELLS_US = new RegExp(
  [
    `^\\W*(?:please,?\\s+)?(?:stop|quit|never|don'?t|do\\s+not)\\s+${BETWEEN}${CONTACT}\\b`,
    "\\bto\\s+be\\s+(?:called|contacted|phoned|texted|e-?mailed|messaged|bothered|disturbed)\\b",
    "\\b(?:told|asked)\\s+(?:you|them|your\\s+\\w+)\\s+not\\s+to\\b|\\bwe\\s+(?:want|would\\s+like)\\s+to\\s+opt\\b|\\brather\\s+you\\b",
  ].join("|"),
);

/**
 * Whether one sentence clearly asks us not to contact the speaker. "We don't
 * email quotes" and "Can customers opt out?" don't: they must not end a call or
 * block a number for everybody.
 */
export const clearlyAskedToStop = (words: string): boolean =>
  clearlyAskedInFrench(words) ||
  words
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .split(/(?<=[.!?])\s+|\n+/)
    .some(
      (sentence) =>
        OPT_OUT.test(sentence) &&
        (ABOUT_THEM.test(sentence) || TELLS_US.test(sentence) || sentence.trim().split(/\s+/).length <= 3),
    );

export function callOutcome(call: {
  status: string;
  summary: string | null;
  transcript: string | null;
  /** The call made a booking (`CalendarBooking.bookedByCallId`). */
  booked: boolean;
}): CallOutcome {
  if (call.status === "NO_ANSWER" || call.status === "VOICEMAIL") return "NO_ANSWER";
  const words = said(call.summary, call.transcript);
  if (asksToStop(words)) return "NOT_INTERESTED";
  if (call.booked) return "BOOKED";
  if (REFUSAL.test(words) || refusedInFrench(words)) return "NOT_INTERESTED";
  if (INTEREST.test(words) || interestedInFrench(words)) return "INTERESTED";
  return SOFT_REFUSAL.test(words) || declinedInFrench(words) ? "NOT_INTERESTED" : "OTHER";
}

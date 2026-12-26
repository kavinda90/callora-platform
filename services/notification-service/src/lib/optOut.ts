/**
 * Does an email reply ask us to stop writing (CAN-SPAM, CASL)? Decided by words,
 * so that it works when Gemini can't be asked. Errs towards opting out. Only the
 * sender's own text counts: what they quote holds our unsubscribe footer.
 * English only.
 */

const MAX_CHARS = 50_000;

// lib/coldEmailRender.ts unsubFooter, also where a client has dropped the quote marks.
const OUR_FOOTER = /don't\s+want\s+these\?[\s>*_]*unsubscribe/gi;
const QUOTED = "\u0000";
// Everything below these is the earlier mail.
const EARLIER_MAIL = [
  /^[ \t]*-{2,}\s*(?:original|forwarded) message\s*-{2,}/im,
  /From:\*?[^\n]{0,200}(?:\n[^\n]{0,200}){0,2}?\n?[ \t*]*(?:Sent|Date):/,
];
// "On <date>, <name> wrote:", which clients may wrap.
const WROTE = /On\s[^\n]{0,80}?\d[^\n]{0,200}?(?:\n[^\n]{0,200}?){0,2}?\bwrote\s?:/g;

function ownText(body: string): string {
  let text = body
    .slice(0, MAX_CHARS)
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(OUR_FOOTER, "")
    .replace(/^[ \t]*>.*$/gm, QUOTED);

  for (const marker of EARLIER_MAIL) {
    const found = marker.exec(text);
    if (found) text = text.slice(0, found.index);
  }

  let kept = "";
  let from = 0;
  for (const header of text.matchAll(WROTE)) {
    const end = header.index + header[0].length;
    kept += text.slice(from, header.index);
    from = end;
    // With marked quotes under it, the sender may have answered below them.
    if (!text.slice(end).trimStart().startsWith(QUOTED)) {
      from = text.length;
      break;
    }
  }
  kept += text.slice(from);

  // Links and addresses: our own unsubscribe URL is one.
  return kept.split(QUOTED).join("").replace(/https?:\/\/\S+|<[^<>\s]*[@/][^<>\s]*>/gi, " ");
}

const MAIL = "(?:e-?mail|mail|message)";
const OPT_OUT = new RegExp(
  [
    "\\bun-?subscri",
    "\\bopt(?:ed|ing)?[ -]?(?:me |us )?out\\b",
    "\\b(?:remove|delete) (?:me|us)\\b",
    // Not "delete this email": confidentiality notices say that.
    "\\b(?:remove (?:my|our|this)|(?:delete|erase|lose) (?:my|our)) (?:e-?mail|address|name|number|details|contact|info)",
    "\\btake (?:me|us|my \\w+|this \\w+) off\\b",
    "\\b(?:taken|removed?) (?:off|from) (?:your|the|this) (?:\\w+ )?(?:list|database)\\b",
    "\\b(?:me|us) off (?:of )?(?:your|the|this) (?:\\w+ )?list\\b",
    "\\b(?:to|please) (?:be|get) removed\\b",
    `\\b(?:stop|quit|cease) (?:(?:all|these|the|your|sending|sending me|sending us) )*(?:${MAIL}(?:s|ing)?\\b|contact(?:ing)?\\b|writing\\b|spamming\\b|bothering\\b|sending\\b)`,
    "\\b(?:do not|don't|never) (?:ever )?(?:(?:e-?mail|mail|contact|message|write(?: to)?) (?:me|us|this)|send (?:me|us) (?:anything|(?:any )?(?:more |further )?(?:of these )?(?:e-?mails|messages)))\\b",
    "\\b(?:do not|don't) (?:e-?mail|contact)(?: again)?[.!]*$",
    `\\bno (?:more|further) (?:${MAIL}s?|contact)\\b`,
    "\\b(?:(?:do not|don't) (?:want|wish)|no longer (?:want|wish)) (?:to (?:receive|get|hear)|(?:any more|any|more|these|your) (?:of (?:these|your) )?(?:e-?mails|messages))",
    "\\bleave (?:me|us) alone\\b",
    "\\bplease stop(?=[.!,]|$)",
    // A line that is only the word.
    "^ ?(?:please )?(?:stop|remove)(?: please)?[.!]* ?$",
  ].join("|"),
  "m",
);

export function asksToOptOut(body: string): boolean {
  return OPT_OUT.test(ownText(body).toLowerCase().replace(/[ \t]+/g, " "));
}

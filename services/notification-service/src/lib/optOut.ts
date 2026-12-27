/**
 * Does an email reply ask us to stop writing (CAN-SPAM, CASL)? Words decide, in
 * two lists. A clear request stands whatever Gemini says. A loose phrase, which
 * an interested reply may hold too, counts only when Gemini gave no answer. Only
 * the sender's own text counts: what they quote holds our unsubscribe footer.
 * Requests in English and French (Canada); quote headers also in German.
 *
 * The text is a stranger's: it is capped, and every pattern takes linear time.
 */

export const MAX_CHARS = 50_000;

// lib/coldEmailRender.ts unsubFooter, also where a client has dropped the quote marks.
const OUR_FOOTER = /don't\s+want\s+these\?[\s>*_]*unsubscribe/gi;
const QUOTED = "\u0000";
// Everything below these is the earlier mail.
const EARLIER_MAIL = [
  /^[ \t]*-{2,}[ \t]*(?:original message|forwarded message|original-nachricht|ursprüngliche nachricht|weitergeleitete nachricht|message d'origine|message transféré)[ \t]*-{2,}/im,
  /(?:From|(?<![A-Za-z])(?:Von|De)) ?:\*?[^\n]{0,200}(?:\n[^\n]{0,200}){0,2}?\n?[ \t*]{0,20}(?:Sent|Date|Gesendet|Datum|Envoyé) ?:/,
];
// "On <date>, <name> wrote:" and its French and German forms.
const ATTRIBUTIONS = [
  { opens: /On\s/g, closes: /\bwrote ?:/g },
  { opens: /\bLe\s/g, closes: /a écrit ?:/g },
  { opens: /\bAm\s/g, closes: /\bschrieb\b[^:]{0,150}:/g },
];
// A client may wrap the header over lines, never over an empty one.
const HEADER_CHARS = 300;

/** Where the quote headers are. Each begins at the last "On" before its date. */
function headers(text: string): { start: number; end: number }[] {
  const found: { start: number; end: number }[] = [];
  for (const { opens, closes } of ATTRIBUTIONS) {
    for (const close of text.matchAll(closes)) {
      const before = text.slice(Math.max(0, close.index - HEADER_CHARS), close.index);
      const block = before.slice(Math.max(before.lastIndexOf("\n\n"), before.lastIndexOf(QUOTED)) + 1);
      let digit = block.length - 1;
      while (digit >= 0 && !(block[digit] >= "0" && block[digit] <= "9")) digit--;
      let open = -1;
      for (const m of block.matchAll(opens)) if (m.index < digit) open = m.index;
      if (open < 0) continue;
      found.push({ start: close.index - block.length + open, end: close.index + close[0].length });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

/** What the sender wrote, without what they quote. */
export function ownText(body: string): string {
  let text = body
    .slice(0, MAX_CHARS)
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[\u00a0\u2007\u202f]/g, " ")
    .replace(/[\u200b\ufeff]/g, "")
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(OUR_FOOTER, "")
    .replace(/^[ \t]*>.*$/gm, QUOTED)
    .replace(/^[ \t]+$/gm, "");

  for (const marker of EARLIER_MAIL) {
    const found = marker.exec(text);
    if (found) text = text.slice(0, found.index);
  }

  let kept = "";
  let from = 0;
  for (const { start, end } of headers(text)) {
    if (start < from) continue;
    kept += text.slice(from, start);
    from = end;
    // With marked quotes under it, the sender may have answered below them.
    if (!text.slice(end, end + HEADER_CHARS).trimStart().startsWith(QUOTED)) {
      from = text.length;
      break;
    }
  }
  kept += text.slice(from);

  // Links and addresses: our own unsubscribe URL is one.
  return kept.split(QUOTED).join("").replace(/https?:\/\/\S+|<(?=[^<>\s@/]*[@/])[^<>\s]*>/gi, " ");
}

// The request ends here, and the next line doesn't take it back ("stop\nby").
const END = "(?=[.!,;]| ?$)(?!\\s*(?:until|till|before|yet|by)\\b)";
const DONT = "(?:do not|don'?t)";
// "You never contact us back" complains, it doesn't ask.
const NOT_YOU = "(?<!\\byou )(?<!\\byou ever )";
const DETAILS = "(?:e-?mail|address|name|number|details|contact|info|data)";
const STOP = "\\b(?:stop|quit|cease)";
const DOING = "(?:e-?mail|mail|contact|messag|spamm|bother|send|writ)ing";

const CLEAR = [
  // A line, or a paragraph, that is only the word.
  "^ ?(?:(?:no|hi|hey)[,.!]? )?(?:please |pls )?(?:stop|remove|unsubscribe|unsuscribe|unsubcribe|unsub)(?: me| us| this| it)?(?: now| please| pls)?(?:[,.!]? (?:thanks|thank you|cheers))?[.!,]*(?: ?[-\u2013\u2014] ?\\w+)? ?$",
  "\\b(?:remove|delete) (?:me|us)\\b(?! from (?:the )?b?cc\\b)",
  "\\bunsubscribe (?:me|us|my (?:e-?mail|address)|this (?:e-?mail|address))\\b",
  `\\bplease unsubscribe${END}`,
  "\\b(?:i|we)(?: would|'d)? (?:like|want|wish|need) to (?:be )?(?:unsubscribed?|removed)\\b(?! from (?:our|my)\\b)",
  "\\bopt (?:me|us) out\\b",
  "\\btake (?:me|us|my (?:e-?mail(?: address)?|address|name|number)) off(?=[.!,;]| ?$| (?:please|pls|now|(?:of )?your|(?:the )?mailing)\\b)",
  "\\b(?:me|us) off (?:of )?(?:your|the|this) (?:\\w+ )?list\\b",
  "\\b(?:please|pls) remove [^\\n!?]{0,80}?\\bfrom (?:(?:your|this) (?:\\w+ )?(?:list|database)|(?:the )?(?:mailing|e-?mail|distribution) list)\\b",
  "^ ?(?:please )?remove from (?:(?:your|the|this) )?(?:\\w+ )?list\\b",
  `\\b(?:remove|delete|erase|lose) my ${DETAILS}`,
  "\\b(?:remove|delete|erase) (?:our|this) [^\\n!?]{0,40}?\\bfrom your (?:\\w+ )?(?:list|database|records)\\b",
  `${STOP} (?:(?:e-?mail|mail|contact|messag|spamm|bother)ing|(?:writing|sending)(?: to)?) (?:me|us)\\b`,
  `${STOP} (?:sending )?(?:all )?(?:these|your) (?:e-?mails|messages)\\b(?! (?:from|going|being|landing|getting))`,
  `\\bplease (?:stop|quit|cease) ${DOING}\\b`,
  `^ ?(?:just )?(?:stop|quit) ${DOING}[.!]* ?$`,
  `\\bplease stop${END}`,
  `${NOT_YOU}\\b(?:${DONT}|never) (?:ever )?(?:e-?mail|mail|contact|message|write(?: to)?) (?:me|us|this (?:address|number|e-?mail))\\b(?! (?:any )?(?:confidential|sensitive|personal|private)\\b)(?!\\s*(?:until|till|before|on|during|this week|after(?! this| today| now))\\b)`,
  `^ ?(?:please )?${DONT} (?:e-?mail|contact)(?: again)?[.!]* ?$`,
  `\\b${DONT} send (?:(?:me|us) )?(?:any )?(?:more|further) (?:e-?mails|messages)\\b`,
  `\\b${DONT} send (?:me|us) (?:(?:any )?(?:e-?mails|messages)|anything(?: else| more)?(?: again)?)${END}`,
  `\\bno (?:more|further) (?:e-?mails?|messages?|contact)(?: from you)?(?:,? (?:please|thanks|thank you|ever))?(?=[.!;]| ?$)`,
  `\\b(?:${DONT}|no longer) (?:want|wish) (?:to hear from you\\b|to (?:receive|get) (?:(?:any|more|further|of|these|your) )*(?:(?:e-?mails|messages)\\b|these(?=[.!]| ?$))|(?:(?:any|more) )*(?:more|these|your) (?:e-?mails|messages)\\b)`,
  "\\bleave (?:me|us) alone\\b",
];

// French, matched without its accents. "Vous ne me contactez plus" complains.
const FR_PLEASE = "(?:s'il (?:vous|te) plait|svp|stp|merci)";
const FR_MAIL = "(?:e-?mails?|mails?|courriels?|messages?|sollicitations?|envois?|communications?)";
const FR_WRITE = "(?:ecri|contact|recontact|envoy|sollicit|relanc|derang|spamm)\\w*";
const FR_ORDER = "(?:ecrivez|(?:re)?contactez|envoyez|sollicitez|relancez|derangez|spammez)";
const FR_REMOVE = "(?:retire|enleve|supprime|efface|raye|ote)[zr]?";
const FR_REMOVED = "(?:retire|enleve|supprime|efface|raye|desabonne|desinscrit)e?s?";
const FR_LIST = "(?:de|des) (?:votre|vos|cette|ta|tes|la) (?:\\w+ ){0,2}?(?:listes?|base|fichiers?)\\b";
const FR_WANT = "(?:veux|voulons|voudrais|souhaite|souhaitons|desire|desirons|aimerais|demande)";
const FR_END = `(?=[.!,;]| ?$| ${FR_PLEASE})`;
const CLEAR_FR = [
  `^ ?(?:(?:non|bonjour)[,.!]? )?(?:(?:${FR_PLEASE}|veuillez|merci de)[,.]? )?(?:me |nous )?(?:stop|stoppez|arret|arrete[zr]?(?: (?:ca|cela))?|desabonne[zr]?|desabonnement|desinscrire|desinscrivez|desinscription)(?:[- ](?:moi|nous))?(?:[,.!]? ${FR_PLEASE})?[.!,]* ?$`,
  "\\b(?:desabonne[zr]?|desinscri(?:s|vez))[- ](?:moi|nous)\\b",
  "\\b(?:veuillez|merci de|pouvez[- ]vous|pourriez[- ]vous|souhaite|veux|voudrais|aimerais) (?:me|nous) (?:desabonner|desinscrire)\\b",
  `\\b${FR_REMOVE}[- ](?:moi|nous)(?:${FR_END}| ${FR_LIST})`,
  `\\b(?:me |nous |m')(?:retirer|enlever|supprimer|effacer|rayer|oter) ${FR_LIST}`,
  `\\b${FR_WANT} (?:a )?etre ${FR_REMOVED}(?:${FR_END}| ${FR_LIST})`,
  `\\b${FR_REMOVE} (?:mon|mes|notre|nos) (?:adresse|e-?mail|mail|courriel|coordonnees|donnees|nom|numero)`,
  `\\b(?:arrete|cesse)[zr]? de (?:me |nous |m')${FR_WRITE}`,
  "\\b(?:arrete[zr]?|cesse[zr]?|ne plus) (?:de )?communiquer avec (?:moi|nous)\\b",
  "\\bne communiquez (?:plus|jamais) avec (?:moi|nous)\\b",
  `\\b(?:arrete|cesse|stoppe)z (?:(?:tous |toutes )?(?:vos|ces|les)|toutes?|tout|d'envoyer des|de m'envoyer des) ${FR_MAIL}`,
  `\\b(?:arrete|cesse)r? (?:tous |toutes )?vos ${FR_MAIL}`,
  `(?<!\\bvous )\\bne (?:me |nous |m')${FR_ORDER} (?:plus|jamais)\\b`,
  `\\bn'envoyez plus (?:rien|(?:de |d')${FR_MAIL})`,
  `\\bne pas (?:me |nous |m')${FR_WRITE}${FR_END}`,
  `\\b(?:veux|voulons|souhaite|souhaitons|desire|desirons) (?:plus|pas) (?:recevoir (?:de |d'|vos |ces |aucun )?(?:\\w+ )?${FR_MAIL}|etre (?:contacte|sollicite|derange))`,
  `\\bne (?:veux|voulons) plus de (?:vos |ces )?${FR_MAIL}`,
  "\\bplus rien recevoir\\b",
  "\\blache[zr]?[- ](?:moi|nous)\\b",
  `(?<!\\bpour )\\bne plus (?:recevoir (?:de |d'|vos |ces )?${FR_MAIL}|(?:me |nous |m')${FR_WRITE})`,
  "\\blaisse[zr]?[- ](?:moi|nous) tranquilles?\\b",
];
const LOOSE_FR = [
  "\\b(?:desabonn|desinscri)",
  `(?<!\\bvous )\\bne (?:pas |plus )?(?:me |nous |m')${FR_WRITE}(?: (?:pas|plus|jamais)\\b)?`,
  `\\b(?:plus|pas) (?:de |d')(?:vos |ces )?${FR_MAIL}\\b`,
  "\\b(?:plus|pas) recevoir\\b",
  `\\b(?:retir|enlev|supprim|effac|ray|ot)\\w* (?:[^\\n!?]{0,80}? )?${FR_LIST}`,
  `\\b(?:arret|cess)\\w* [^\\n!?]{0,40}?\\b${FR_MAIL}\\b`,
];

const LOOSE = [
  "\\bun-?(?:subscri|suscri|subcri)",
  "[,.] ?stop[.!]* ?$",
  "\\bno e-?mails?,? (?:please|pls)\\b",
  `\\b${DONT} send (?:any )?(?:e-?mails|messages)\\b`,
  `\\bremove my \\w+ ${DETAILS}`,
  "\\b(?:take|remove) [^\\n!?]{0,80}? (?:off|from) (?:your|this|the) (?:\\w+ )?(?:list|database|records)\\b",
  "\\bunsub\\b",
  "\\bopt(?:ed|ing)?[ -]?out\\b",
  `\\b(?:remove (?:our|this)|(?:delete|erase|lose) our) ${DETAILS}`,
  "\\btake (?:my|this) \\w+ off\\b",
  "\\b(?:taken|removed?) (?:off|from) (?:(?:your|the|this) )?(?:\\w+ )?(?:list|database)\\b",
  "\\b(?:to|please) (?:be|get) removed\\b",
  `${STOP} (?:(?:all|these|the|your|sending|sending me|sending us) )*(?:(?:e-?mail|mail|message)(?:s|ing)?|contact(?:ing)?|writing|spamming|bothering|sending)\\b`,
  `\\b(?:${DONT}|never) (?:ever )?(?:(?:e-?mail|mail|contact|message|write(?: to)?) (?:me|us|this)|send (?:me|us) anything)\\b`,
  `\\b${DONT} (?:e-?mail|contact)(?: again)?[.!]*$`,
  "\\bno (?:more|further) (?:e-?mails?|mail|messages?|contact)\\b",
  `\\b(?:${DONT}|no longer) (?:want|wish) (?:to (?:receive|get|hear)|(?:any more|any|more|these|your) (?:of (?:these|your) )?(?:e-?mails|messages))`,
];

// "If you no longer wish to get these, unsubscribe": a condition or a footer. Up to
// the end of its sentence or paragraph.
const IF_SENTENCE = /(?<=^|[.!?] |\n)(?:if|si)\b(?:(?!\n\n)[^.!?])*/g;

const CLEAR_RE = new RegExp([...CLEAR, ...CLEAR_FR].join("|"), "m");
const LOOSE_RE = new RegExp([...LOOSE, ...LOOSE_FR].join("|"), "m");

/** The own text as written, and with wrapped lines joined: plain-text mail wraps mid-sentence. */
function forms(body: string): string[] {
  const lines = ownText(body)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[*_]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n");
  return [lines, lines.replace(/(?<!\n)\n(?!\n)/g, " ")];
}

/** A clear request: it decides alone. */
export function asksToOptOut(body: string): boolean {
  return forms(body).some((text) => CLEAR_RE.test(text.replace(IF_SENTENCE, "-")));
}

/** A clear request or a loose phrase: for when nothing better can judge the reply. */
export function mayAskToOptOut(body: string): boolean {
  return forms(body).some((text) => CLEAR_RE.test(text) || LOOSE_RE.test(text));
}

const MAX_SUBJECT = 2_000;
/** Lower case, one space, and without "Re:" and the like, wherever they stand. */
const bare = (subject: string) =>
  subject
    .slice(0, MAX_SUBJECT)
    .toLowerCase()
    .replace(/(?<![\p{L}\p{N}])(?:re|fwd?|tr|aw) ?:/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
const WORD_BEFORE = /[\p{L}\p{N}]$/u;
const WORD_AFTER = /^[\p{L}\p{N}]/u;

/**
 * What the sender wrote in the subject, in lower case. Our own subject, still in it
 * after "Re:", is cut out: our words can't ask us to stop. What stands before and
 * after it goes on lines of its own.
 */
export function ownSubject(subject: string, sent: string | null | undefined): string {
  const text = bare(subject);
  const ours = bare(sent ?? "");
  const parts: string[] = [];
  let from = 0;
  if (ours) {
    for (let at = text.indexOf(ours); at >= 0; at = text.indexOf(ours, at + ours.length)) {
      const end = at + ours.length;
      const inWord =
        (WORD_AFTER.test(ours) && WORD_BEFORE.test(text.slice(Math.max(0, at - 2), at))) ||
        (WORD_BEFORE.test(ours) && WORD_AFTER.test(text.slice(end, end + 2)));
      if (inWord) continue;
      parts.push(text.slice(from, at));
      from = end;
    }
  }
  parts.push(text.slice(from));
  return parts
    .map((part) =>
      part
        .replace(/^ ?[[(](?:ext|external|externe)[\])]/, "")
        .replace(/\((?:was|etait|était) ?:? ?$/, "")
        .replace(/^[^\p{L}\p{N}]+/u, "")
        .replace(/(?<=[\p{L}\p{N}])[^\p{L}\p{N}]+$/u, ""),
    )
    .filter(Boolean)
    .join("\n");
}

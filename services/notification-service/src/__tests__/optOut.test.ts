/** CAL-174 — the words that decide an opt-out in an email reply, and their cost on hostile text. */
import { describe, it, expect } from "vitest";
import { asksToOptOut, mayAskToOptOut, ownSubject, MAX_CHARS } from "../lib/optOut.js";
import { htmlToText, MAX_HTML_CHARS } from "../lib/htmlToText.js";

const FOOTER = `Sent by Sam.\nDon't want these? Unsubscribe.\nCallora — Redot Global, 25 Outreach Way`;
const quoted = (text: string) => text.split("\n").map((l) => `> ${l}`).join("\n");
const HEADER = "On Mon, Dec 1, 2026 at 9:00 AM Sam <sam@send.example> wrote:";
const EARLIER = "Please remove me if this is not relevant. Reply stop.";

describe("a clear request", () => {
  it.each([
    "please remove me",
    "Remove us from your list.",
    "UNSUBSCRIBE",
    "unsubscribe me please",
    "Please unsubscribe.",
    "unsub",
    "I'd like to be unsubscribed",
    "STOP",
    "*STOP*",
    "Stop.",
    "Stop, thanks",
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
    "Please do not send any more emails",
    "No more emails.",
    "No further contact, please.",
    "Take me off your mailing list",
    "take my address off",
    "Can you get me off this list?",
    "I want to be removed.",
    "Please delete my email address",
    "Delete my data",
    "dont email me again",
    "unsuscribe",
    "stop pls",
    "Stop this.",
    "STOP - Jane",
    "Take us off please.",
    "Please remove me if this isn't for restaurants.",
    "If only. Remove me.",
    "remove my name from your records",
    "Please remove jane@acme.com from your list",
    "Remove from list",
    "I do not wish to receive these",
    "I no longer want to hear from you",
    "opt me out",
    "leave me alone",
    "remove",
    "Not for us, thanks.\n\nPlease remove me.\nJane",
    // Wrapped lines and odd spaces.
    "Thanks for reaching out, but this is not for us, so please remove\nme from your list",
    "Could you stop emailing\r\nme",
    "please remove\u00a0me",
    // A request above the quote header, with and without an empty line.
    `On December 1 I asked you to unsubscribe me.\n\n${HEADER}\n${quoted("Hi")}`,
    `On December 1 I asked you to unsubscribe me.\n${HEADER}\nHi`,
    // "wrote:" far below an "On": not one header, as an empty line is between.
    "On 1 May you mailed me. Please remove me.\n\nAs I already wrote: no.",
  ])("is seen in %j", (body) => {
    expect(asksToOptOut(body)).toBe(true);
  });

  it.each([
    ["above the quoted mail", `please remove me\n\n${HEADER}\n\n${quoted(FOOTER)}`],
    ["below the quoted mail", `${HEADER}\n> Would Tuesday work?\n> ${FOOTER.split("\n")[0]}\n\nNo. Remove me.`],
    ["between quoted lines", "> Would Tuesday work?\nstop emailing me\n> Sam"],
    ["above an unmarked earlier mail", `unsubscribe\n\n${HEADER}\nHello there`],
    ["in a long reply with CRLF", "Hi,\r\n\r\nstop\r\n\r\nJane"],
    ["in HTML with a named apostrophe", htmlToText("<p>Don&rsquo;t email me</p>")],
    ["in HTML with a numbered apostrophe", htmlToText("<p>Don&#8217;t email me</p>")],
    ["in HTML with a hex space", htmlToText("<p>remove&#xa0;me</p>")],
  ])("is seen %s", (_where, body) => {
    expect(asksToOptOut(body)).toBe(true);
  });
});

/** Not decided alone; counted when Gemini gives no answer. */
describe("a loose phrase", () => {
  it.each([
    "Interested, but I don't want to get locked into a long contract. Can we talk?",
    "I don't want to receive a generic proposal, can we do a call Tuesday?",
    "Can clients opt out of the contract after a year?",
    "Does it stop contacting leads once they reply?",
    "No further contact needed until Tuesday, see you then.",
    "Sounds good.\n\nIf you received this in error, please remove this email from your system.",
    "Sounds good.\n\nJane\nTo unsubscribe from our newsletter click here",
    "Don't email me before Monday, I'm away. Then let's talk.",
    "Don't send me anything\nuntil we have spoken.",
    "How do you stop your emails going to spam?",
    "What needs to be removed from the old database?",
    "If you don't email me the quote by Friday I'll go with another vendor.",
    "Hi Sam. If you don't contact us\nby Tuesday we'll go elsewhere.",
    "You never contact us back! I'm still interested.",
    "We want to unsubscribe from our current vendor and move to you. Price?",
    "No more emails, let's get on a call. Tuesday 3pm?",
    "Yes.\n\nIf you no longer wish to receive these emails, click here.",
    "Yes.\n\nIf you do not want to receive our newsletter,\nplease unsubscribe.",
    "Do not email us confidential information.",
    // Opt-outs that are not sure enough to stand alone.
    "This is spam, stop",
    "No emails please",
    "Don't send emails to this address",
    "please remove my work email",
    "Please take jane@acme.com off your list",
    "Remove Acme Ltd from your database",
  ])("%j", (body) => {
    expect(asksToOptOut(body)).toBe(false);
    expect(mayAskToOptOut(body)).toBe(true);
  });
});

describe("French (CAL-181)", () => {
  it.each([
    "Désabonnez-moi",
    "desabonner",
    "Désabonnement, svp.",
    "ARRÊT",
    "Arrêtez!",
    "Bonjour,\n\nVeuillez me désabonner.\nJeanne",
    "Merci de me retirer de votre liste.",
    "Retirez-moi de vos listes de diffusion",
    "Enlevez-nous de la liste svp",
    "Retirez-moi, s'il vous plaît.",
    "Supprimez mon adresse courriel.",
    "Arrêtez de m\u2019écrire",
    "Cessez de nous contacter.",
    "Arrêtez vos courriels",
    "Ne m'écrivez plus.",
    "Merci, mais ne me contactez plus jamais",
    "Je ne souhaite plus recevoir vos courriels.",
    "Je ne veux pas recevoir de mails.",
    "Nous ne souhaitons plus être contactés",
    "J'aimerais ne plus recevoir de messages",
    "Laissez-moi tranquille",
    "Arrêtez vos envois",
    "Merci d'arrêter vos courriels",
    "Veuillez m'enlever de votre liste",
    "Je veux être retiré de votre liste",
    "Je demande à être retirée.",
    "Ôtez-moi de votre liste",
    "Je ne veux plus de vos courriels",
    "N'envoyez plus rien",
    "Ne pas me contacter",
    "Veuillez ne plus communiquer avec moi",
    "Ne communiquez plus avec nous.",
    "Cessez toute communication",
    "Stop svp",
    "Stop merci",
    "Stoppez vos envois",
    "Arrêtez ça",
    "Je ne veux plus rien recevoir de vous",
    "Lâchez-moi",
  ])("%j is a clear request", (body) => {
    expect(asksToOptOut(body)).toBe(true);
    expect(asksToOptOut(body.normalize("NFD"))).toBe(true);
  });

  it.each([
    "Ne me contactez pas avant lundi, puis parlons-en.",
    "Oui, mardi.\n\nSi vous ne souhaitez plus recevoir nos courriels, cliquez ici pour vous désabonner.",
    "Oui.\n\nPour ne plus recevoir nos courriels, cliquez ici.",
    "Plus de courriels svp",
    "Envoyez-moi plus de courriels svp",
    "Je veux plus de messages comme celui-ci",
    "Personne ne me contacte jamais",
    "Je n'ai pas de courriel, merci d'appeler",
    "Comment arrêter les emails indésirables avec votre outil?",
    "Mon associé a été retiré de votre liste, pourquoi?",
    "Ne me contacte plus",
    "On veut se désabonner de notre fournisseur actuel. Quel est votre prix?",
  ])("%j is only a loose one", (body) => {
    expect(asksToOptOut(body)).toBe(false);
    expect(mayAskToOptOut(body)).toBe(true);
  });

  it.each([
    "Oui, appelez-moi mardi.",
    "Combien ça coûte?",
    "Pas intéressé, merci.",
    "Je suis absent jusqu'à lundi.",
    "Vous ne me contactez plus! Je suis toujours intéressé.",
    "Pouvez-vous me retirer un doute?",
    "Votre courriel est arrivé.",
  ])("%j is none", (body) => {
    expect(mayAskToOptOut(body)).toBe(false);
  });
});

describe("the subject counts when the sender wrote it", () => {
  it.each([
    ["Unsubscribe", "Stop losing leads", "unsubscribe"],
    ["Re: unsubscribe", "Stop losing leads", "unsubscribe"],
    ["RE: Re: STOP", "Hello", "stop"],
    ["Re: Stop emailing leads by hand", "Stop emailing leads by hand", ""],
    ["RE : Stop  emailing leads", "Re: stop emailing leads", ""],
    ["Unsubscribe Re: Stop emailing leads", "Stop emailing leads", "unsubscribe"],
    ["STOP - Re: Hello", "Hello", "stop"],
    ["Re: Hello - please remove me from your list", "Hello", "please remove me from your list"],
    ["no Re: Hello (stop)", "Hello", "no\nstop"],
    ["Unsubscribe", "s", "unsubscribe"],
    ["[External] STOP", "Hello", "stop"],
    ["[EXT] Re: Hello", "Hello", ""],
    ["STOP / Hello", "Hello", "stop"],
    ["Hello? STOP!", "Hello", "stop"],
    ["STOP (was: Hello)", "Hello", "stop"],
    ["\u{1F6D1} STOP", "Hello", "stop"],
    ["remove me", null, "remove me"],
    ["remove me", "", "remove me"],
    ["", "Hello", ""],
  ])("%j after %j is %j", (subject, sent, own) => {
    expect(ownSubject(subject, sent)).toBe(own);
  });
});

it.each([["re:", "x"], ["a ", "a"], ["- ", "-"], ["é", "é"]])("a subject of 2 million characters of %j is quick", (unit, sent) => {
  const started = performance.now();
  asksToOptOut(ownSubject(unit.repeat(1_000_000), sent));
  expect(performance.now() - started).toBeLessThan(300);
});

describe("not an opt-out", () => {
  it.each([
    "How much is it?",
    "Sounds good, call me Tuesday.",
    "Not interested, thanks.",
    "I am out of office until Monday.",
    "We can stop by your office on Friday.",
    "Please stop by any time.",
    "If you are near, please stop\nby our office.",
    "Don't send me the deck yet, let's talk first.",
    "Can the setup fee be removed?",
    "Could you take us off Salesforce by March? Then yes.",
    "Interested. Please remove me from cc and add Jane, our buyer.",
    "You never contacted our other branch.",
    "If you received this in error, please delete this email and any attachments.",
    "We stopped using our old vendor, so tell me more.",
  ])("%j", (body) => {
    expect(mayAskToOptOut(body)).toBe(false);
  });

  it.each([
    ["quote marks", `Yes, Tuesday.\n\n${HEADER}\n${quoted(`Hi Jane\n${FOOTER}`)}`],
    ["a wrapped header", `Yes.\n\nOn Mon, Dec 1, 2026 at 9:00 AM Sam\n<sam@send.example> wrote:\n\n${EARLIER}`],
    ["a header glued to the answer", `Yes.On Mon, Dec 1, 2026 Sam wrote:Unsubscribe here`],
    ["an Outlook header", `Yes.\n\nFrom: Sam <sam@send.example>\nSent: Monday\nTo: Jane\n\n${EARLIER}`],
    ["an original-message line", `Yes.\n-----Original Message-----\n${EARLIER}`],
    ["a French header", `Oui, mardi.\n\nLe lun. 1 déc. 2026 à 09:00, Sam <s@send.example> a écrit :\n${EARLIER}`],
    [
      "French Gmail as HTML",
      htmlToText(`<div>Oui, mardi.</div><div>Le&nbsp;lun. 1 d&eacute;c. 2026, Sam a &eacute;crit&nbsp;:<br></div><blockquote>${EARLIER}</blockquote>`),
    ],
    ["a French Outlook header", `Oui.\n\nDe : Sam\nEnvoyé : lundi\nÀ : Jane\n\n${EARLIER}`],
    ["a French original-message line", `Oui.\n-----Message d'origine-----\n${EARLIER}`],
    ["a German header", `Ja gerne.\n\nAm Mo., 1. Dez. 2026 um 09:00 Uhr schrieb Sam\n<s@send.example>:\n\n${EARLIER}`],
    ["a German Outlook header", `Ja gerne.\n\nVon: Sam\nGesendet: Montag, 1. Dezember 2026\nAn: Jane\n\n${EARLIER}`],
    ["a German original-message line", `Ja.\n-----Ursprüngliche Nachricht-----\n${EARLIER}`],
    ["our footer with nothing marking it", `Yes, Tuesday.\n\n${FOOTER}`],
    ["our footer with a link", "Yes.\nDon\u2019t want these? Unsubscribe <https://api.example/api/email/unsubscribe?t=x>."],
    ["our footer with a wrapped quote mark", "Yes.\n> Don't want these?\nUnsubscribe"],
    ["our link alone", "Yes. https://api.example/api/email/unsubscribe?t=abc"],
    ["only quoted text", quoted(`Reply stop to opt out.\n${FOOTER}`)],
  ])("with %s", (_what, body) => {
    expect(mayAskToOptOut(body)).toBe(false);
  });
});

describe("hostile text", () => {
  const MB5 = 5 * 1024 * 1024;
  const fill = (unit: string, size = MB5) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  const timed = (run: () => unknown) => {
    const started = performance.now();
    run();
    return performance.now() - started;
  };

  it("reads no further than the cap", () => {
    expect(asksToOptOut(`${" ".repeat(MAX_CHARS - 20)}\nremove me`)).toBe(true);
    expect(asksToOptOut(`${" ".repeat(MAX_CHARS)}\nremove me`)).toBe(false);
  });

  it("converts no further than the HTML cap", () => {
    expect(htmlToText(`${"a".repeat(MAX_HTML_CHARS)}remove me`)).not.toContain("remove");
  });

  it.each(["&#0;", "&#xd800;", "&#9999999;", "&toString;", "&constructor;"])("leaves %s as it is", (entity) => {
    expect(htmlToText(`a ${entity} b`)).toBe(`a ${entity} b`);
  });

  it("leaves out the head, also a small one", () => {
    expect(htmlToText("<head><title>remove me</title></head><p>Yes</p>")).toBe("Yes");
  });

  it("finds the reply behind style, head and comment blocks larger than the cap", () => {
    const big = "p { color: red }\n".repeat(MAX_HTML_CHARS / 10);
    const html = `<html><head><style>${big}</style></head><!-- ${big} --><style>${big}</style><script>${big}</script><body><header>Jane</header><div>remove me</div></body></html>`;
    expect(htmlToText(html)).toBe("Jane\nremove me");
  });

  it.each([
    "<div",
    "</li",
    "<style",
    "<script",
    "<head",
    "<!--",
    "<",
    "<br ",
    "</p",
    "&#",
    "\n",
    "<style></style",
    "<!-->",
  ])("converts 5 MB of %j quickly", (unit) => {
    expect(timed(() => htmlToText(fill(unit)))).toBeLessThan(1500);
  });

  // Many places for a header to start, then one run that the old "[ \t*]*" went through from each.
  it("judges a run of stars under From: lines quickly", () => {
    const line = "From:".repeat(40);
    expect(timed(() => asksToOptOut(`${line}\n${line}\n${line}${"*".repeat(MAX_CHARS)}`))).toBeLessThan(100);
  });

  it.each([
    ["<", `<${"@".repeat(MAX_CHARS)}`],
    ["From: lines", `From:\nFrom:\nFrom:${"*".repeat(MAX_CHARS)}`],
    ["From:", fill("From:")],
    ["De:", fill("De:")],
    ["wrote:", fill("On 1 wrote:")],
    ["On", fill("On 1 ")],
    ["a écrit", fill("Le 1 a écrit:")],
    ["schrieb", fill("Am 1 schrieb")],
    ["headers over quotes", fill("On 1 wrote:\n> x\n")],
    ["dashes", fill("-")],
    ["arretez de", fill("arretez de ")],
    ["retire", fill("retire x ")],
    ["ne me contact", fill("ne me contact")],
    ["veux plus recevoir", fill("veux plus recevoir vos ")],
    ["retirez-moi de votre", fill("retirez-moi de votre x ")],
    ["accents", fill("e\u0301")],
    ["si", fill("si ")],
    ["arret x", fill("arret x ")],
    ["ne plus me", fill("ne plus me contact ")],
    ["veux etre retire", fill("veux etre retire de votre x ")],
    ["spaces", `don't${fill(" ")}`],
    ["our footer", fill("don't want these? ")],
    ["newlines", fill("\n")],
    ["quote marks", fill(">\n")],
    ["links", fill("http://")],
    ["angle brackets", fill("<a/")],
    ["please remove", fill("please remove ")],
    ["take", fill("take ")],
    ["if", fill("if ")],
    ["sentences with if", fill(". if")],
    ["if after empty lines", fill("\n\nif")],
    ["remove this", fill("remove this ")],
    ["stop all", `stop ${fill("all ")}`],
    ["receive any", `don't want to receive ${fill("any ")}`],
    ["more", `don't want ${fill("more ")}`],
  ])("judges %s quickly", (_what, body) => {
    expect(timed(() => mayAskToOptOut(body))).toBeLessThan(500);
  });
});

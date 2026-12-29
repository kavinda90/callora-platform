/** CAL-271: a call in French counts as what the person said, and an opt-out still comes first. */
import { describe, expect, it } from "vitest";
import { callOutcome } from "../lib/callOutcome.js";
import { objectionInFrench } from "../lib/frenchOutcome.js";

const judge = (words: Partial<Parameters<typeof callOutcome>[0]>) =>
  callOutcome({ status: "COMPLETED", summary: null, transcript: null, booked: false, ...words });
const user = (text: string) => judge({ transcript: `AI: Êtes-vous intéressé par un rendez-vous?\nUser: ${text}` });

describe("outcome", () => {
  it.each([
    "Ça ne m'intéresse pas.", "ca m'interesse pas", "Je ne suis pas intéressé", "Chu pas intéressée", "On n'est plus intéressés",
    "Je ne suis pas du tout intéressé", "Ça ne m’intéresse vraiment pas", "J'en veux pas", "On n'a pas besoin de ça", "J'ai pas envie",
    "Aucun intérêt", "C'est pas pour nous", "Non merci", "Non, merci.", "Je ne veux pas de rendez-vous",
  ])("refusal: %s", (text) => expect(user(text)).toBe("NOT_INTERESTED"));

  it.each([
    "Oui, ça m'intéresse", "Je suis intéressée", "Ça m'intéresse pas mal", "Oui, ça m'intéresse, pas de problème", "Rappelez-moi demain",
    "Pouvez-vous me rappeler?", "On peut prendre rendez-vous", "Envoyez-moi les détails",
  ])("interest: %s", (text) => expect(user(text)).toBe("INTERESTED"));

  it.each(["Ne me rappelez plus", "Ça m'intéressait, mais arrêtez de m'appeler", "Enlevez-moi de votre liste"])("opt-out: %s", (text) =>
    expect(judge({ transcript: `User: ${text}`, booked: true })).toBe("NOT_INTERESTED"),
  );

  it.each(["Allô?", "Oui, bonjour", "C'est qui?", "Un instant"])("neither: %s", (text) => expect(user(text)).toBe("OTHER"));

  it.each([
    ["Le client n'est pas intéressé.", "NOT_INTERESTED"], ["Le client a refusé.", "NOT_INTERESTED"],
    ["Elle s'est montrée intéressée.", "INTERESTED"], ["Le client souhaite être rappelé.", "INTERESTED"],
  ])("summary: %s", (summary, outcome) => expect(judge({ summary })).toBe(outcome));

  it("keeps a real booking, unless they refuse contact", () => {
    expect(judge({ transcript: "User: Non, pas intéressé par autre chose", booked: true })).toBe("BOOKED");
  });
});

describe("objections", () => {
  it.each([
    ["C'est trop cher pour nous", "price"], ["On n'a pas le budget", "price"], ["C'est pas le bon moment", "timing"], ["Le mois prochain peut-être", "timing"],
    ["On a déjà un fournisseur", "incumbent_vendor"], ["C'est pas moi qui décide", "no_authority"], ["Faut que j'en parle avec mon associé", "no_authority"],
    ["Je dois en parler avec mon patron", "no_authority"], ["Ça m'intéresse pas", "no_need"], ["Envoyez-moi ça par courriel", "stall_info_request"],
    ["Oui, ça m'intéresse", undefined], ["Yes, that sounds good", undefined], ["We already have a meeting", undefined],
  ])("%s: %s", (text, label) => expect(objectionInFrench(text)).toBe(label));
});

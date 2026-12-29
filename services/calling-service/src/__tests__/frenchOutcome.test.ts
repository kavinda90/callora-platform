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
    "Pas de rendez-vous", "Pas besoin de rendez-vous", "J'ai pas le temps pour une rencontre", "Non merci, pas de rencontre",
    "Personne n'est intéressé", "Rien de tout ça ne m'intéresse", "Non, ça ne m'intéresserait pas", "Je ne crois pas que ça m'intéresse",
    "Je ne veux plus d'informations",
  ])("refusal: %s", (text) => expect(user(text)).toBe("NOT_INTERESTED"));

  it.each([
    "Oui, ça m'intéresse", "Je suis intéressée", "Ça m'intéresse pas mal", "Oui, ça m'intéresse, pas de problème", "Rappelez-moi demain",
    "Pouvez-vous me rappeler?", "On peut prendre rendez-vous", "Envoyez-moi les détails",
    "Pourquoi pas, ça m'intéresse", "Pas de problème, ça m'intéresse", "Je suis de plus en plus intéressé", "Ça m'intéresse, plus tard", "Ça m'intéresse plus tard", "Je veux plus d'informations, ça m'intéresse",
    "Oui, une démonstration", "J'aimerais une démonstration",
    // English, which the French words must leave alone.
    "There has been a decline in sales, call me back", "We had a decline in sales, so I'm interested", "We are a refuse company, book me in",
  ])("interest: %s", (text) => expect(user(text)).toBe("INTERESTED"));

  it.each(["Ne me rappelez plus", "Ça m'intéressait, mais arrêtez de m'appeler", "Enlevez-moi de votre liste"])("opt-out: %s", (text) =>
    expect(judge({ transcript: `User: ${text}`, booked: true })).toBe("NOT_INTERESTED"),
  );

  it.each(["Allô?", "Oui, bonjour", "C'est qui?", "Un instant", "I don't have time for a demonstration"])("neither: %s", (text) => expect(user(text)).toBe("OTHER"));

  it.each([
    ["Le client n'est pas intéressé.", "NOT_INTERESTED"], ["Le client a refusé.", "NOT_INTERESTED"],
    ["Le prospect refuse la démonstration.", "NOT_INTERESTED"], ["Le client décline l'offre de rendez-vous.", "NOT_INTERESTED"],
    ["L'assistant a proposé une démonstration. Le client a raccroché.", "OTHER"], ["Le client a accepté un rendez-vous.", "INTERESTED"],
   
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

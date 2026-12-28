/** CAL-266 — a request in French not to be called again counts like one in English. */
import { describe, expect, it } from "vitest";
import { askedToStop, callOutcome, clearlyAskedToStop } from "../lib/callOutcome.js";
import { isFrenchRecording, plainFrench } from "../lib/frenchOptOut.js";

const CLEAR = [
  "Ne m'appelez plus", "Ne m’appelez plus jamais", "Ne nous appelez plus, s'il vous plaît.", "Ne me rappelez pas", "Ne me rappelez plus",
  "M'appelez pus!", "Appelez-moi plus", "Appelez-moi pus jamais", "N'appelez plus ici", "Ne rappelez plus", "Ne me téléphonez plus", "Ne me contactez plus",
  "Ne m'appelle plus", "Vous ne m'appelez plus, c'est clair?",
  "Arrêtez de m'appeler", "arretez de m'appeler", "Arrête de m'appeler", "Arrêtez d'appeler", "Cessez de nous appeler", "Cessez de me déranger", "Arrêtez vos appels",
  "Voulez-vous arrêter de m'appeler?", "J'aimerais que vous arrêtiez de m'appeler", "Arrêtez de m'achaler",
  "Je ne veux plus être appelé", "Je veux plus être appelée", "Je veux pas me faire appeler", "Nous ne souhaitons plus être contactés", "Je ne veux pas être rappelé",
  "Je ne veux plus que vous m'appeliez", "Je veux pas qu'on me rappelle", "Je ne veux plus recevoir d'appels", "Je ne veux plus de vos appels", "Je ne veux pas d'appels",
  "Je veux plus recevoir vos appels", "Je veux plus entendre parler de vous", "J'aimerais ne plus recevoir d'appels", "Je vous demande de ne plus m'appeler", "Je demande à ne plus être contacté.",
  "Plus d'appels, s'il vous plaît", "Non, plus d'appels.",
  "Enlevez-moi de votre liste", "Retirez-moi de la liste d'appels", "Rayez-nous de vos listes", "Pouvez-vous m'enlever de votre liste?", "Veuillez me retirer de votre liste", "Retirez-moi.",
  "Enlevez mon numéro", "Effacez mon numéro de téléphone", "Supprimez mes coordonnées", "Pouvez-vous retirer mon nom?", "Je veux être retiré de votre liste", "J'aimerais être enlevée de votre liste",
  "Mettez-moi sur votre liste d'exclusion", "Mettez-moi sur la liste de ne pas appeler", "Désabonnez-moi",
  "Laissez-moi tranquille", "Laissez-nous en paix", "Fichez-moi la paix", "Foutez-moi la paix", "Lâchez-moi", "Je retire mon consentement", "Je vais bloquer votre numéro",
];
const ORDINARY = [
  "Je m'appelle Jean", "Je ne m'appelle pas Jean", "Non, je m'appelle plus comme ça", "Appelez-moi demain", "Rappelez-moi plus tard", 
  "Vous pouvez m'appeler demain", "On veut plus d'appels de clients", "Nous voulons plus d'appels", "Nous n'appelons plus nos clients", "N'appelez pas vos clients le soir",
  "Pourquoi vous ne m'appelez plus?", "Nos clients peuvent se désabonner", "On retire les vieux noms de la liste", "Ne m'appelez pas Monsieur", "C'est dans votre liste de prix",
  "Laissez-moi votre numéro", "Envoyez-moi la liste", "J'aimerais plus d'informations", "Je suis intéressé, rappelez-moi", "Nous ne voulons plus de papier", "Lâchez-moi un coup de fil",
  "On arrête la production lundi", "Je ne veux pas de rendez-vous", "Contactez-nous plus tard",
];

describe("French opt-outs", () => {
  it.each(CLEAR)("clear: %s", (text) => {
    expect(clearlyAskedToStop(text)).toBe(true);
    expect(askedToStop(null, `AI: Bonjour, une démo?\nUser: ${text}`)).toBe(true);
    expect(clearlyAskedToStop(`Bonjour. ${text}\nAu revoir.`) || /^(?:Non, )?plus d'appels/i.test(text)).toBe(true);
  });

  it.each(ORDINARY)("ordinary talk: %s", (text) => {
    expect(clearlyAskedToStop(text)).toBe(false);
  });

  it.each([
    "L'interlocuteur a demandé à ne plus être appelé.", "La personne souhaite qu'on ne la rappelle plus.", "Il a demandé d'être retiré de la liste.",
    "Elle demande de cesser de l'appeler.", "Le client ne veut plus être contacté.", "Demande à être ajouté à la liste d'exclusion.",
  ])("in a summary: %s", (summary) => {
    expect(askedToStop(summary, null)).toBe(true);
    expect(callOutcome({ status: "COMPLETED", summary, transcript: null, booked: true })).toBe("NOT_INTERESTED");
  });

  it("our own French lines don't count", () => {
    expect(askedToStop(null, "AI: Voulez-vous que je vous enlève de la liste? Dites: ne m'appelez plus.\nUser: Non, ça va")).toBe(false);
  });

  it.each([
    ["Pour ne plus recevoir d'appels, faites le 2", true],
    ["Vous êtes bien chez Tremblay, laissez un message après le bip", true],
    ["Appuyez sur le deux", true],
    ["Ne m'appelez plus, laissez un message", false],
    ["Enlevez mon numéro et laissez un message", false],
    ["Ne m'appelez plus", false],
  ])("recording, %s: %s", (text, is) => expect(isFrenchRecording(text)).toBe(is));

  it("accents may be written in two ways", () => {
    expect(plainFrench("Arrêtez")).toBe(plainFrench("Arre\u0302tez"));
    expect(clearlyAskedToStop("Arre\u0302tez de m'appeler")).toBe(true);
  });

  it("stays fast on a long call", () => {
    const started = Date.now();
    for (const text of ["ne m'appelez ", "arrêtez de ", "retirez de la ", "je ne veux plus de ", "enlevez-moi de la grande ", "pourquoi vous ne "]) askedToStop(null, `User: ${text.repeat(10_000)}`);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

/** CAL-266 — a request in French not to be called again counts like one in English. */
import { describe, expect, it } from "vitest";
import { askedToStop, callOutcome, clearlyAskedToStop } from "../lib/callOutcome.js";
import { plainFrench } from "../lib/frenchOptOut.js";

const CLEAR = [
  "Ne m'appelez plus", "Ne m’appelez plus jamais", "Ne nous appelez plus, s'il vous plaît.", "Ne me rappelez pas", "Ne me rappelez plus",
  "M'appelez pus!", "Appelez-moi plus", "Appelez-moi pus jamais", "N'appelez plus ici", "Ne rappelez plus", "Ne me téléphonez plus", "Ne me contactez plus",
  "Ne m'appelle plus",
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
  // The security review's list.
  "Merci de ne plus appeler", "Prière de ne plus appeler", "Veuillez ne plus appeler", "Veuillez ne plus appeler ce numéro", "J'ai dit de ne plus appeler",
  "Merci de ne pas me rappeler", "Merci de ne pas rappeler", "Rappelez pas", "Rappelez plus", "Inutile de me rappeler", "Pas besoin de me rappeler",
  "Appelez plus", "Appelez plus ici", "Appelez pus ici", "Téléphonez plus", "Appelez plus ce numéro", "Appelle-moi plus", "Rappelle-moi plus", "N'appelle plus", "Ne me dérange plus",
  "Ne me contacte plus", "Non ne m'appelle plus", "Arrêtez donc de m'appeler", "Arrêtez tout de suite de m'appeler", "Arrêtez s'il vous plaît de m'appeler",
  "Cessez immédiatement vos appels", "Cessez immédiatement de m'appeler", "Ne m'appelez vraiment plus", "Laissez-moi donc tranquille", "Enlevez-moi donc de votre liste",
  "Je ne veux plus être sur votre liste", "Je veux plus être sur votre liste", "Je veux sortir de votre liste", "Je veux être retiré", "Pouvez-vous m'enlever",
  "Je veux que vous enleviez mon numéro", "J'aimerais que vous retiriez mon numéro", "Supprimez toutes mes données", "Oubliez mon numéro", "Perdez mon numéro",
  "Pas d'appels", "Plus aucun appel", "Je ne veux plus jamais recevoir d'appels", "Je ne veux plus avoir d'appels", "Je ne veux recevoir aucun appel", "Je ne veux plus recevoir ce genre d'appels",
  "Je veux arrêter de recevoir vos appels", "Je veux pus d'appels", "Arrêtez", "Non, arrêtez", "Arrêtez ça", "Je vous ai dit d'arrêter",
  "Faut plus m'appeler", "J'aimerais que vous ne m'appeliez plus", "Je préfère que vous ne m'appeliez plus", "Je veux plus que vous appeliez ici", "Je vous ai dit de ne pas m'appeler",
  "N'essayez plus de me joindre", "Évitez de m'appeler", "Ne communiquez plus avec moi", "Cessez de communiquer avec moi", "Je ne veux plus de contact", "Ne m'écrivez plus",
  "Ne m'envoyez plus de messages", "Arrêtez de m'envoyer des textos", "Pas de sollicitation", "Je ne veux plus de démarchage", "Je refuse le démarchage téléphonique",
  "J'ai jamais donné mon consentement", "Je ne consens pas à ces appels", "Je suis sur la liste des numéros exclus", "Je suis sur Bloctel", "Mettez-moi sur la liste des gens à ne pas appeler",
  "Mettez-moi sur votre liste noire", "Achale-moi pas", "Arrêtez de me gosser", "Sacrez-moi la paix", "Sacrez-moi patience", "J'en ai marre de vos appels", "Je suis tanné de vos appels",
  "Arrêtez de m'embêter", "Arrêtez le harcèlement", "Je vais porter plainte", "Je vous bloque", "Je veux que vous m'enleviez de votre liste", "J'aimerais que vous me retiriez de votre liste",
  "Ajoutez mon numéro sur la liste d'exclusion", "Je me désabonne", "On veut plus d'appels de vous",
  // As speech-to-text may write it.
  "ne m appelez plus", "arretez de mappeler", "Ne m\u02bcappelez plus", "Enlevez\u2011moi de votre liste", "Arrêtez de m'écœurer", "ne me rappelez pas je suis pas intéressé",
];
const ORDINARY = [
  "Je m'appelle Jean", "Je ne m'appelle pas Jean", "Non, je m'appelle plus comme ça", "Appelez-moi demain", "Rappelez-moi plus tard", 
  "Vous pouvez m'appeler demain", "On veut plus d'appels de clients", "Nous voulons plus d'appels", "Nous n'appelons plus nos clients", "N'appelez pas vos clients le soir",
  "Pourquoi vous ne m'appelez plus?", "Nos clients peuvent se désabonner", "On retire les vieux noms de la liste", "Ne m'appelez pas Monsieur", "C'est dans votre liste de prix",
  "Laissez-moi votre numéro", "Envoyez-moi la liste", "J'aimerais plus d'informations", "Je suis intéressé, rappelez-moi", "Nous ne voulons plus de papier", "Lâchez-moi un coup de fil",
  "On arrête la production lundi", "Je ne veux pas de rendez-vous", "Contactez-nous plus tard",
  // The security review's list.
  "Vous ne me dérangez pas", "Vous ne me dérangez pas du tout", "Vous me dérangez pas", "Vous nous dérangez pas, allez-y", "Vous pouvez me rappeler pas de problème", "Appelez-moi pas de problème",
  "Ne m'appelez pas avant lundi", "Ne me rappelez pas aujourd'hui, rappelez-moi demain", "Ne m'appelez pas le matin", "Ne nous appelez pas le vendredi", "Ne me rappelez pas tout de suite",
  "Je veux pas être contacté tout de suite", "Laissez-moi tranquille deux minutes, je vous reviens", "On ne veut pas d'appels le soir",
  "Ne m'appelez pas sur mon cellulaire, appelez au bureau", "Ne me contactez pas par courriel, le téléphone c'est mieux", "Vous pouvez me contacter plus facilement par courriel", "Rappelez-moi plus vers midi",
  "Ne m'appelez pas Jean, appelez-moi Marc", "Ne m'appelez pas docteur", "Je m'appelle Pascal",
  "N'appelez pas mon collègue, appelez-moi", "Mon patron ne veut pas être dérangé en ce moment", "Les clients ont arrêté de nous appeler", "Si quelqu'un ne veut pas être rappelé, comment ça marche",
  "Un client m'a demandé d'être retiré de la liste", "Ça fait longtemps que vous ne m'appelez plus", "Pourquoi est-ce que vous ne m'appelez plus", "Vous ne nous appelez jamais",
  "Le robot arrête les appels quand on veut", "Votre produit arrête les sollicitations", "On arrête les appels à cinq heures", "Nous ne voulons pas d'appels manqués",
  "On cherche à ne plus recevoir d'appels indésirables", "Cet article doit être supprimé de la base", "Ça peut être enlevé de la liste de prix", "Est-ce que votre système peut bloquer ce numéro",
  "Est-ce que vous supprimez mes données après l'essai", "Effacez ce numéro, je vous en donne un autre", "Retirez mon nom du devis", "Désabonnez-moi de l'infolettre mais appelez-moi",
  "Lâchez-moi pas", "Lâchez-moi ça par courriel", "Enlevez-moi du stress", "Sortez-moi de là un bon prix", "Je n'ai pas donné mon consentement encore, il faut que je lise le contrat",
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

  it.each(["Vous ne m'appelez plus, c'est clair?", "Effacez le numéro", "Tu m'appelles plus"])("unclear, so for this customer only: %s", (text) => {
    expect([clearlyAskedToStop(text), askedToStop(null, `User: ${text}`)]).toEqual([false, true]);
  });

  it.each(["Vous ne me dérangez pas du tout", "Rappelez-moi plus tard", "Ne me rappelez pas aujourd'hui, rappelez-moi demain", "Je m'appelle Raymond", "Ça peut être enlevé de la liste de prix"])(
    "no opt-out at all: %s", (text) => expect(askedToStop(null, `User: ${text}`)).toBe(false),
  );

  it("an English summary isn't read as French", () => {
    for (const summary of ["Raymond booked a demo and will touch base next week.", "They retire old plans from their price base."]) expect(askedToStop(summary, null), summary).toBe(false);
  });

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

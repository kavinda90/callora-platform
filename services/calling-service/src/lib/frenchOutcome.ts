/**
 * CAL-271 — refusals, interest and objections in French, for the outcome of a call.
 * They change only what a call is counted as: who may be called again is decided in
 * `frenchOptOut.ts`. Written for `plainFrench`: no accents, plain apostrophes.
 */
import { plainFrench } from "./frenchOptOut.js";

// "Pas mal interesse" says yes, and "plus" can mean "more": "de plus en plus",
// "plus tard", "plus d'informations".
const NO = "(?:pas(?! mal\\b)|(?<!\\b(?:de|en|beaucoup|encore|bien) )plus(?! (?:tard|que|en|de|d')(?:\\b|(?<=')))|pus|jamais|aucunement|nullement)";
const INTERESS = "interess(?:e|es|ee|ees|ent|ait|aient|erait|eraient)\\b";
const MEETING = "(?:rendez-vous|rdv|rencontres?|reunions?|demonstrations?|demos?)\\b";
const WORDS = (most: number) => `(?:[\\w']+ ){0,${most}}`;
/** French only: "a decline in sales" is English. */
const THEY = "(?:il|elle|client|cliente|prospect|personne|interlocuteur|interlocutrice|contact|dame|monsieur|qui)";
const REFUSAL = new RegExp(
  [
    `\\b${NO} ${WORDS(3)}${INTERESS}|\\b(?:personne|rien) ${WORDS(4)}(?:m'|n')?${INTERESS}`,
    `\\b(?:crois|pense) pas que ${WORDS(2)}(?:m')?${INTERESS}`,
    `\\b${INTERESS} ${WORDS(2)}?${NO}`,
    `\\b(?:veux|veut|voulons|souhaite|souhaitons) (?:${NO}|rien)`,
    "\\bne (?:veux|veut|voulons) plus\\b",
    `\\b(?:ai|a|avons|avez) ${NO} ${WORDS(1)}(?:besoin|envie|le temps)\\b`,
    `\\b(?:pas|plus|aucune?|sans) (?:besoin )?(?:de |d')?${MEETING}`,
    "\\b(?:aucun|sans|pas d')\\s?(?:interet|besoin)\\b|\\bpas besoin\\b|\\bdesinteress",
    `\\b${THEY} (?:n')?(?:a |ont )?${WORDS(1)}(?:refuse|decline)\\b|\\b(?:j'ai|nous avons) (?:refuse|decline)\\b|\\b(?:refuse|decline) (?:la|le|les|l'|cette|notre|de|toute?) ?\\w`,
    "\\bpas pour (?:moi|nous)\\b",
  ].join("|"),
);
// A meeting that is only named, "l'assistant a propose une demonstration", says nothing.
const WANTS =
  "(?:prendre|prends|prenons|prenez|fixer|fixons|planifier|planifions|ceduler|reserver|veux|voudrais|voudrait|aimerais|aimerait|accepte|accepter|oui|d'accord)";
const INTEREST = new RegExp(
  [
    `\\b${INTERESS}`,
    `\\b${WANTS},? ${WORDS(3)}${MEETING}`,
    "\\br?appel(?:ez|le)[- ](?:moi|nous)\\b|\\b(?:me|nous) rappeler\\b|\\betre rappelee?s?\\b",
    "\\benvo(?:yez|ie)[- ](?:moi|nous)\\b|\\b(?:m'|me |nous )envoyer\\b",
  ].join("|"),
);
const SOFT_REFUSAL = /\bnon,? merci\b|\bca (?:ira|va aller),? merci\b/;

export const refusedInFrench = (words: string): boolean => REFUSAL.test(plainFrench(words));
export const interestedInFrench = (words: string): boolean => INTEREST.test(plainFrench(words));
export const declinedInFrench = (words: string): boolean => SOFT_REFUSAL.test(plainFrench(words));

/** The same labels as the English list in `callSignals.ts`, in the same order. */
const OBJECTIONS: Array<{ rx: RegExp; label: string }> = [
  { rx: /\btrop (?:cher|chere|dispendieux|couteux)\b|\bpas (?:les moyens|le budget|de budget)\b|\bhors (?:de )?(?:notre |mon )?budget\b/, label: "price" },
  { rx: /\b(?:pas|mauvais) (?:le bon |le )?moment\b|\boccupee?s? (?:en ce moment|la|maintenant|presentement)\b|\b(?:mois|trimestre|annee) prochaine?\b|\ban prochain\b/, label: "timing" },
  { rx: /\b(?:avons|ai|a|travaill\w+|utilis\w+) deja\b|\bdeja (?:un|une|quelqu'un) \b|\bsatisfaits? (?:de|avec) (?:notre|mon|nos)\b/, label: "incumbent_vendor" },
  { rx: /\bpas moi qui (?:decide|m'occupe|gere)|\b(?:mon|ma|notre) (?:patron|patronne|directeur|directrice|associee?|conjointe?) (?:qui )?decide\b|\ben parler? (?:a|avec)\b/, label: "no_authority" },
  { rx: REFUSAL, label: "no_need" },
  { rx: /\benvo(?:yez|ie)[- ](?:moi|nous)\b|\b(?:m'|me |nous )envoyer\b|\bpar courriel\b/, label: "stall_info_request" },
];
export const objectionInFrench = (words: string): string | undefined => {
  const text = plainFrench(words);
  return OBJECTIONS.find(({ rx }) => rx.test(text))?.label;
};

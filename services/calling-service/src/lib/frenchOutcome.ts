/**
 * CAL-271 — refusals, interest and objections in French, for the outcome of a call.
 * They change only what a call is counted as: who may be called again is decided in
 * `frenchOptOut.ts`. Written for `plainFrench`: no accents, plain apostrophes.
 */
import { plainFrench } from "./frenchOptOut.js";

// "pas mal interesse" and "ca m'interesse pas mal" say yes.
const NO = "(?:pas(?! mal\\b)|plus|pus|aucunement|nullement)";
const REFUSAL = new RegExp(
  [
    `\\b${NO} (?:[\\w']+ ){0,3}interess`,
    `\\binteress(?:e|es|ent|ait) (?:[\\w']+ ){0,2}?${NO}\\b`,
    `\\b(?:veux|veut|voulons|souhaite|souhaitons) (?:${NO}|rien)\\b`,
    `\\b(?:ai|a|avons|avez) ${NO} (?:[\\w']+ )?(?:besoin|envie)\\b`,
    "\\b(?:aucun|sans|pas d')\\s?(?:interet|besoin)\\b|\\bdesinteress|\\b(?:a|ai|avons) (?:poliment )?(?:refuse|decline)\\b",
    "\\bpas pour (?:moi|nous)\\b",
  ].join("|"),
);
const INTEREST = new RegExp(
  [
    "\\binteress(?:e|es|ee|ees|ent|erait)\\b",
    "\\b(?:rendez-vous|rdv|demonstration|rencontre[rz]?)\\b",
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

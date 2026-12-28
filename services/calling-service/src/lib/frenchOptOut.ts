/**
 * CAL-266 — French requests not to be called again: Callora calls Quebec (D-022).
 * Speech is written down with or without accents, and "ne" is often not said, so
 * both are optional. Matched against `plainFrench` text.
 */

/** Lower case, no accents, plain apostrophes and spaces. */
export const plainFrench = (text: string): string =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\S\n]+/g, " ");

const ME = "(?:me |nous |m')";
/** Never "appelle": "je m'appelle" is somebody's name. */
const CALL = "(?:r?appele[rz]|recontacte[rz]|contacte[rz]|telephone[rz]|derange[rz]|sollicite[rz]|harcele[rz]|achale[rz]|ecoeure[rz]|texte[rz]|joindre)";
const CALLED = "(?:r?appele|recontacte|contacte|derange|sollicite|harcele|joint|texte)e?s?";
const NO_MORE = "(?:plus|pus|pas|jamais)";
const CALLS = "(?:appels?|coups? de (?:fil|telephone)|telephones|sollicitations?|messages?|textos?)";
const REMOVE = "(?:enleve|retire|raye|supprime|efface|ote|biffe|sorte|sorti|sor)[zrst]?";
const REMOVED = "(?:enleve|retire|raye|supprime|efface|ote|biffe)e?s?";
const LIST = "(?:listes?|base|fichiers?|registres?)\\b";
const WANT = "(?:veux|veut|voulons|voudrais|voudrait|voudrions|souhait\\w+|desir\\w+|aimerai\\w+|aimerions|demand\\w+)";
const NUMBER = "(?:numeros?|noms?|coordonnees|donnees|informations?|telephone)";
/** "Why do you never call me any more?" complains. */
const NOT_WHY = "(?<!\\bpourquoi (?:vous |tu )?(?:ne )?)";

const CLEAR = [
  // Ne m'appelez plus. M'appelez pus. Appelez-moi plus. N'appelez plus ici. Not "ne m'appelez pas Jean".
  `${NOT_WHY}\\b${ME}${CALL} ?(?:plus|pus|jamais|pas)\\b(?! (?:monsieur|madame|tard|souvent|tot)\\b)`,
  `\\b${CALL}[- ](?:moi|nous) ?(?:plus|pus|pas|jamais)\\b(?! (?:tard|tot)\\b)`,
  `\\bn'(?:r?appelez) (?:plus|pus|jamais|pas)\\b(?! (?:monsieur|madame|vos|nos|les|des|vous)\\b)`,
  `\\bne (?:rappelez|telephonez|contactez) (?:plus|pus|jamais|pas)\\b(?! (?:vos|nos|les|des)\\b)`,
  // Said to one person: "ne m'appelle plus", not "je ne m'appelle pas Jean".
  "(?:^ {0,3}|[.,!?] {0,3}|\\bs'il te plait,? )(?:ne )?(?:m'|nous |me r)appelles? (?:plus|pus|jamais)\\b",
  // Arrêtez de m'appeler. Cessez vos appels. Arrêtez d'appeler ici.
  `\\b(?:arret|cess)\\w* (?:de |d')${ME}?${CALL}\\b(?! (?:vos|nos|les|des)\\b)`,
  `\\b(?:arrete|cesse)[zr]? (?:tous |tout |avec )?(?:ces|vos|les|tes) ${CALLS}\\b`,
  // Je ne veux plus être appelé. Je veux plus que vous m'appeliez. J'aimerais ne plus recevoir d'appels.
  `\\b${WANT} (?:${NO_MORE}|a ne ${NO_MORE}|de ne ${NO_MORE}|ne ${NO_MORE}) (?:jamais )?(?:etre|me faire|nous faire|se faire) (?:r?appele|${CALLED})`,
  `\\b${WANT} ${NO_MORE} (?:qu'on|que vous|que l'on|que tu) ${ME}(?:r?appel|contact|recontact|telephon|derang)\\w*`,
  `\\b(?:ne |n')(?:\\w+ )?(?:veux|veut|voulons|souhaite|souhaitons|desire|desirons) ${NO_MORE} (?:recevoir )?(?:de |d'|vos |ces |aucun )(?:vos |ces |autres? )?${CALLS}\\b`,
  `\\b(?:veux|voulons|souhaite|souhaitons|desire|desirons) ${NO_MORE} (?:recevoir (?:de |d'|vos |ces |aucun )(?:vos |ces |autres? )?${CALLS}|entendre parler de vous|de vos ${CALLS})\\b`,
  `\\bne plus (?:recevoir (?:de |d'|vos |ces |aucun )(?:vos |ces )?${CALLS}|${ME}${CALL}|etre ${CALLED})(?=[ .,!?;]|$)`,
  `^ {0,3}(?:non,? |ok,? |bon,? )?plus (?:d'|jamais d')${CALLS}(?:,? (?:s'il (?:vous|te) plait|svp|merci))?[.! ]{0,4}$`,
  // Enlevez-moi de votre liste. Retirez mon numéro. Je veux être retiré de la liste.
  `\\b${REMOVE}[- ](?:moi|nous)(?= ?(?:[.,!?;]|$)| (?:de|du|des|s'il|svp|tout de suite|immediatement)\\b)`,
  `\\b${ME}(?:enlever|retirer|rayer|supprimer|effacer|oter|sortir) (?:de|du|des) (?:\\w+ ){0,3}?${LIST}`,
  `\\b${REMOVE} (?:mon|mes|notre|nos|ce) ${NUMBER}\\b`,
  `\\betre ${REMOVED} (?:de|du|des) (?:\\w+ ){0,3}?${LIST}`,
  "\\b(?:mettez|inscrivez|ajoutez)[- ](?:moi|nous) (?:sur|dans|a) (?:\\w+ ){0,3}?(?:d')?(?:exclusion|ne pas (?:r?appeler|contacter)|numeros exclus)\\b",
  "\\bdesabonne[zr]?[- ](?:moi|nous)\\b|\\bdesinscri(?:s|vez)[- ](?:moi|nous)\\b|\\b(?:me|nous) (?:desabonner|desinscrire)\\b",
  // Laissez-moi tranquille. Fichez-nous la paix. Lâchez-moi.
  "\\b(?:laisse[zr]?|fiche[zr]?|fou(?:s|tez)|lache[zr]?)[- ](?:moi|nous) (?:tranquilles?|la paix|en paix|patience)\\b|\\blache[zr]?[- ](?:moi|nous)\\b(?! (?:un|une|votre|le|ton)\\b)",
  "\\b(?:retire|revoque|annule) (?:mon|notre) consentement\\b|\\bn'ai (?:pas|jamais) (?:donne|consenti)\\b[^\\n.!?]{0,30}\\b(?:consentement|appele)\\w*",
  "\\b(?:bloque[rz]?|bloquer) (?:votre|ce|ton) numero\\b",
];

/** Also about somebody else, as in a summary: enough for this customer, not for everybody. */
const LOOSE = [
  `\\bne (?:plus|pas|jamais) (?:etre |se faire |le |la |les |l'|lui |leur )(?:r?appel|contact|recontact|telephon|derang|sollicit|joint)\\w*`,
  `\\bqu'on (?:ne )?(?:le |la |les |l')(?:r?appell?|contact|recontact|derang)\\w* ${NO_MORE}\\b`,
  `\\b(?:cess|arret)\\w* (?:de |d'|les |ces )(?:le |la |les |l'|lui )?(?:r?appel|contact|telephon|derang)\\w*`,
  `\\b(?:retir|enlev|supprim|effac|ray)\\w* (?:[^\\n.!?]{0,60}? )?${LIST}`,
  `\\bplus (?:aucun |d'|de )${CALLS}\\b(?= (?:de (?:votre|notre|leur) part|de vous)\\b)`,
  "\\bne (?:plus|pas) (?:recevoir|vouloir) (?:de |d'|aucun )(?:\\w+ )?(?:appel|sollicitation)",
  "\\bliste (?:d'exclusion|de numeros exclus)\\b|\\b(?:desabonn|desinscri)",
];

const clear = new RegExp(CLEAR.join("|"), "m");
const any = new RegExp([...CLEAR, ...LOOSE].join("|"), "m");

/** The person clearly asks us not to call them. */
export const clearlyAskedInFrench = (words: string): boolean => clear.test(plainFrench(words));
/** Somebody asked for it, perhaps told by a summary. Errs on the side of not calling. */
export const askedInFrench = (words: string): boolean => any.test(plainFrench(words));

const RECORDING =
  /\b(?:appuyez|faites|composez|tapez) (?:sur )?(?:le |la )?(?:\d|un|deux|trois|quatre|cinq|six|sept|huit|neuf|zero|etoile|diese|carre)\b|\bapres (?:le (?:bip|signal|timbre)|la tonalite)\b|\blaisse[zr] (?:un|votre|nous un) (?:\w+ )?message\b|\bvous (?:etes bien|avez (?:bien )?joint)\b|\bboite vocale\b/;
const PERSONAL = /\b(?:m'|nous |me r)appele[rz]\b|\bappele[rz] (?:plus|pus)\b|\bmon numero\b|[- ](?:moi|nous) de\b/;
/** A recorded French greeting or menu, not a person. */
export const isFrenchRecording = (words: string): boolean => {
  const text = plainFrench(words);
  return RECORDING.test(text) && !PERSONAL.test(text);
};

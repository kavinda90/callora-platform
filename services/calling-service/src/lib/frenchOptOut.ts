/**
 * CAL-266 — French requests not to be called again: Callora calls Quebec (D-022).
 * Speech is written down with or without accents, and "ne" is often not said, so
 * both are optional. Each sentence is judged alone, as `plainFrench` text.
 */

/** Lower case, no accents, plain apostrophes, hyphens and spaces, no filler words. */
export const plainFrench = (text: string): string =>
  text
    .toLowerCase()
    .replace(/\u0153/g, "oe")
    .replace(/[\u2018\u2019\u02bc\u02b9\u2032\u00b4`]/g, "'")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/[^\S\n]+/g, " ")
    // "m appelez", "mappeler", "n appelez", "d appels".
    .replace(/\b([mnd]) ?(?=r?appel(?:e|l|s|\b))/g, "$1'")
    .replace(/,? ?\b(?:donc|immediatement|vraiment|absolument|s'il (?:vous|te) plait|svp|stp)\b,?/g, "");

const ME = "(?:me |nous |m')";
const TO_ME = "[- ](?:moi|nous)";
/** Never "appelle": "je m'appelle" is somebody's name. */
const CALL = "(?:r?appele|recontacte|contacte|telephone|derange|sollicite|harcele|achale|ecoeure|embete|emmerde|gosse|texte)[rz]|joindre|ecrire|ecrivez";
const V = `(?:${CALL})`;
const YOU_CALL = "(?:(?:r?appel|(?:re)?contact|telephon|derang|sollicit|achal|ecriv)i?ez)";
/** Said to one person. */
const TU = "(?:r?appelles?|recontactes?|contactes?|telephones?|deranges?|achales?|ecoeures?|textes?)";
const CALLED = "(?:r?appele|recontacte|contacte|derange|sollicite|harcele|joint|texte)e?s?";
const GONE = "(?:plus jamais|plus|pus|jamais)";
const NO = `(?:${GONE}|pas)`;
const CALLS =
  "(?:appels?|coups? de (?:fil|telephone)|telephones|sollicitations?|messages?|textos?|contacts?|demarchages?|harcelement|publicites?)\\b(?! (?:manques?|indesirables?|perdus?|entrants?|le|la|du|en|apres|avant|pendant|a cinq|a \\d)\\b)";
const REMOVE = "(?:enleve|retire|raye|supprime|efface|ote|biffe|sorte)[rz]?";
const REMOVE_INF = "(?:enlever|retirer|rayer|supprimer|effacer|oter|biffer|sortir)";
const YOU_REMOVE = "(?:enlev|retir|ray|supprim|effac|ot|biff|sort)iez";
const REMOVED = "(?:enleve|retire|raye|supprime|efface|ote|biffe)e?s?";
const LIST = "(?:listes?(?! de (?:prix|clients?|pieces|invites))|bases? de donnees|fichiers?|registres?)\\b";
const FROM_LIST = `(?:de|du|des) (?:\\w+ ){0,3}?${LIST}`;
const MY_NUMBER =
  "(?:mon|mes|notre|nos) (?:numeros?(?: de (?:telephone|cellulaire))?|noms?|coordonnees|donnees|informations?|telephone)(?: personnelles)?";
const WANT =
  "(?:(?:^|[,;] ?|\\b)(?:je|j'|on|nous) (?:ne |n')?(?:vous |te )?|j'|^(?:non,? )?)(?:veux|veut|voulons|voudrais|voudrions|souhaite|souhaitons|souhaiterais|desire|desirons|aimerais|aimerions|prefere|prefererais|demande|demandons)";
const ASK = "(?:pouvez[- ]vous|pourriez[- ]vous|voulez[- ]vous|vous pouvez|peux[- ]tu|veuillez|merci de|priere de)";
/** The request ends here. After "pas", a time, a way or a name makes it something else. */
const END =
  "(?= ?(?:[,;:]|$)| (?:ici|du tout|merci|encore|jamais|a ce numero|sur ce numero|ce numero|chez nous|c'est|je|j'|ok|une fois|pour de bon)(?![\\w-]))";
/** "Plus" as in "later", "earlier", "more easily". */
const MORE = "(?! ?(?:tard|tot|facilement|souvent|vite|rapidement|vers|apres|avant|en|a \\d|haut|loin)\\b)";
/** Where an order starts. */
const ORDER = "(?:^|[,;:] ?|\\b(?:non|ok|bon|mais|et|alors|la) )";
const NOW = "(?:(?:tout de suite|maintenant|un peu|toujours|la) )?";
/** Not "they stopped calling us", nor "the robot stops the calls". */
const STOP = "(?:arretez|cessez|stoppez|arretiez|cessiez|arreter|cesser|(?<!\\b(?:ai|as|a|avons|avez|ont|il|elle|on|ils|elles|qui) )(?:arrete|cesse))";

const CLEAR = [
  // Ne m'appelez plus. M'appelez pus. Ne me rappelez pas. Not after "vous": that may complain.
  `(?<!\\b(?:vous|tu) (?:ne )?)\\b${ME}${V} ${GONE}\\b${MORE}`,
  `(?<!\\b(?:vous|tu) (?:ne )?)\\b${ME}${V} pas${END}`,
  // Appelez-moi plus. Appelle-moi pus. Achale-moi pas.
  `\\b(?:${V}|${TU})${TO_ME} ${GONE}\\b${MORE}`,
  `\\b(?:${V}|${TU})${TO_ME} pas${END}`,
  // N'appelez plus ici. Rappelez plus. Merci de ne plus appeler. J'ai dit de ne pas rappeler.
  `${ORDER}(?:n'|ne )?(?:r?appelez|r?appelle|telephonez|contactez) ${NO}${END}`,
  `\\b(?:merci de|priere de|veuillez|dit de|demande de|demander de|prefere|prefererais|aimerais) ne ${NO} (?:${ME})?${V}(?! (?:vos|nos|les|des)\\b)`,
  `\\bne ${NO} (?:${ME})${V}${END}`,
  `\\b(?:inutile|pas besoin|pas la peine|evitez) (?:de |d')${ME}${V}${END}`,
  `\\bfaut (?:plus|pus) ${ME}${V}|\\bfaut pas ${ME}${V}${END}`,
  // Ne m'appelle plus. Not "je ne m'appelle plus Jean", "personne ne m'appelle plus".
  `(?<!\\b(?:je|tu|il|elle|on|qui|personne|rien|ca|cela|vous) (?:ne )?)(?<![a-z'])(?:ne |n')?(?:m'|nous |me )?${TU} ${GONE}${END}`,
  "\\bn'essaye[zr]? plus de (?:me|nous) (?:joindre|contacter|rappeler)\\b",
  "\\bcommuniquez (?:plus|pus|jamais|pas) avec (?:moi|nous)\\b",
  `\\bm'envoyez (?:plus|pus|jamais|pas) (?:de |d'|vos )${CALLS}`,
  // Arrêtez de m'appeler. Cessez vos appels. Arrêtez.
  `\\b${STOP} ${NOW}de (?:toujours )?${ME}${V}`,
  `\\b${STOP} ${NOW}(?:de |d')${V}${END}`,
  `\\b${STOP} ${NOW}de (?:communiquer avec (?:moi|nous)|m'envoyer (?:des |vos |ces )${CALLS})`,
  `\\b${STOP} ${NOW}(?:tous |tout |avec )?(?:vos|tes) ${CALLS}`,
  `${ORDER}(?:${ASK} )?(?:arrete[rz]?|cesse[rz]?) ${NOW}(?:tous |tout |toutes )?(?:ces|les|le) ${CALLS}`,
  "^(?: ?(?:non|ok|bon|la),?){0,3} ?(?:arretez|arrete|cessez)(?: (?:ca|tout|tout de suite|maintenant|la|merci)){0,2} ?$|\\bdit d'arreter\\b",
  `\\b${STOP} de recevoir (?:vos|ces|des) ${CALLS}`,
  // Je ne veux plus être appelé. J'aimerais que vous ne m'appeliez plus.
  `${WANT} (?:ne )?(?:${GONE}|a ne ${GONE}|de ne ${GONE}) (?:jamais )?(?:etre|me faire|nous faire|se faire) (?:r?appeler|${CALLED})`,
  `${WANT} (?:ne )?pas (?:etre|me faire|nous faire|se faire) (?:r?appeler|${CALLED})${END}`,
  `${WANT} ${NO} (?:qu'on|que vous|que tu) (?:${ME})?(?:r?appell?|(?:re)?contact|telephon|derang)\\w*${END}`,
  `\\b(?:veux|voudrais|aimerais|aimerions|prefere|prefererais|demande|souhaite) que (?:vous|tu) (?:ne )?${ME}${YOU_CALL} ${NO}${END}`,
  // Je ne veux plus recevoir d'appels. "On veut plus d'appels" alone can mean more of them.
  `${WANT} (?:ne )?${NO} (?:jamais )?(?:recevoir|avoir) (?:(?:aucun|de|d'|vos|ces|ce genre|autres?) ?){1,3}${CALLS}`,
  `\\b(?:ne|n') ?(?:veux|veut|voulons|souhaite|souhaitons|desire|desirons) (?:${GONE}|pas) (?:jamais )?(?:(?:de|d'|vos|ces|aucun|autres?) ?){1,3}${CALLS}`,
  `\\bje veux pas (?:d'|de |de vos )${CALLS}|${WANT} pus (?:d'|de |de vos )${CALLS}|${WANT} plus de vos ${CALLS}|${WANT} plus (?:d'|de )${CALLS} de (?:vous|votre part)\\b`,
  `\\bne (?:veux|veut|voulons) (?:plus )?recevoir aucun ${CALLS}`,
  `${WANT} ${NO} (?:entendre parler de vous|(?:etre|figurer) (?:sur|dans) (?:votre|vos|cette|la) ${LIST})`,
  "^(?:non,? |ok,? |bon,? )?(?:plus|pas|pus) (?:jamais )?(?:d'|de |aucune? )(?:appels?|sollicitations?|telephones?)(?:,? ?merci)? ?$",
  // Enlevez-moi de votre liste. Retirez mon numéro. Je veux être retiré.
  `\\b${REMOVE}${TO_ME}(?: ${FROM_LIST}|(?= ?(?:[,;]|$)| (?:tout de suite|maintenant|merci)\\b))`,
  `\\b(?:${ASK}|vouloir|veux|voudrais|aimerais) ${ME}(?:${REMOVE_INF}|desabonner|desinscrire)(?: ${FROM_LIST}|${END})`,
  `\\bque (?:vous|tu) ${ME}${YOU_REMOVE}(?: ${FROM_LIST}|${END})`,
  `(?:${ORDER}(?:${ASK} )?|\\bque vous |\\b${ASK} )(?:${REMOVE}|${YOU_REMOVE}|oubliez|perdez) (?:toutes? )?${MY_NUMBER}(?: ${FROM_LIST}|${END}|(?= (?:et|de votre)\\b))`,
  `${WANT} (?:etre ${REMOVED}|sortir)(?: ${FROM_LIST}|${END})`,
  `\\b(?:mettez|inscrivez|ajoutez|mettre|ajouter)(?:${TO_ME}| ${MY_NUMBER}) (?:sur|dans|a) (?:[\\w']+ ){0,5}?(?:d'exclusion|ne pas (?:r?appeler|contacter)|numeros exclus|liste noire|liste rouge)\\b`,
  "\\bje suis (?:deja )?(?:inscrite? )?(?:sur|a|dans) (?:bloctel|la liste (?:d'exclusion|(?:nationale )?des numeros (?:de telecommunication )?exclus))",
  `\\b(?:desabonne[zr]?|desinscri(?:s|vez))${TO_ME}(?: ${FROM_LIST}|${END})|\\bje me (?:desabonne|desinscris)\\b`,
  // Laissez-moi tranquille. Fichez-nous la paix. Lâchez-moi.
  `\\b(?:laisse[zr]?|fiche[zr]?|fou(?:s|tez)|sacre[zr]?|lache[zr]?)${TO_ME} (?:tranquilles?|la paix|en paix|patience)(?:${END}| avec\\b)`,
  `\\blache[zr]?${TO_ME}(?= ?(?:[,;]|$)| avec\\b)`,
  "\\bje (?:retire|revoque|annule) (?:mon|tout) consentement\\b|\\bconsens pas a (?:ces|vos|cet)\\b",
  `\\b(?:n'ai|j'ai|n'avons) (?:jamais|pas) donne (?:mon|notre) (?:consentement|accord)(?! encore)${END}`,
  "\\bje (?:vais|veux) (?:vous bloquer|bloquer (?:votre|ce) numero|porter plainte|vous (?:signaler|denoncer))\\b|\\bje (?:vous|te) bloque\\b",
  `\\b(?:marre|assez|tannee?s?|fatiguee?s?|ecoeuree?s?) (?:de|d') ?(?:vos|ces|tes) ${CALLS}|\\bje refuse (?:le|tout|vos|ces|les) ${CALLS}`,
];

/** Also about somebody else, as in a summary: enough for this customer, not for everybody. */
const LOOSE = [
  `\\bvous (?:ne )?${ME}${V} ${GONE}\\b${MORE}|\\btu (?:ne )?${ME.replace(")", "|me )")}${TU} ${GONE}\\b`,
  `\\bne (?:plus|pas|jamais) (?:etre |se faire |le |la |les |l'|lui |leur )(?:r?appel|contact|recontact|telephon|derang|sollicit|joint)\\w*`,
  `\\bqu'on (?:ne )?(?:le |la |les |l')(?:r?appell?|contact|recontact|derang)\\w* ${NO}\\b`,
  `\\bne (?:veut|veulent|souhaite|souhaitent|desire|desirent) (?:plus|pas) (?:etre|se faire) (?:r?appeler|${CALLED})`,
  "\\b(?:cesser|cesse|arreter|arrete) (?:de |d')(?:le |la |les |l'|lui )(?:r?appel|contact|telephon|derang)\\w*",
  `\\b(?:etre|demande a etre|demande d'etre) ${REMOVED} ${FROM_LIST}`,
  `\\b(?:effacez|supprimez|enlevez|retirez) (?:ce|le) numero\\b`,
  "\\bne (?:plus|pas) (?:recevoir|vouloir) (?:de |d'|aucun )(?:\\w+ )?(?:appel|sollicitation)s?\\b(?! (?:manques?|indesirables?)\\b)",
  "\\bliste (?:d'exclusion|(?:de|des) numeros exclus)\\b",
];

const clear = new RegExp(CLEAR.join("|"));
const loose = new RegExp(LOOSE.join("|"));
/** "You're not disturbing me" is an invitation to go on. */
const NOT_DISTURBING = /\b(?:vous|tu|ca|cela) (?:ne )?(?:me |nous |m')?derange[zs]? (?:pas|jamais|aucunement)\b/g;
/** "Not Jean, call me Marc", "not today, call me tomorrow": a call is welcome. */
const INVITES = /\b(?:r?appele[rz]?|r?appelle|contacte[rz])[- ](?:moi|nous)\b(?! (?:plus|pus|pas|jamais)\b)|\b(?:pour|pouvez|peux) (?:me |nous |m')?r?(?:appeler|contacter)\b/;

const sentences = (words: string): string[] =>
  plainFrench(words)
    .split(/[.!?\u2026\n]+/)
    .map((sentence) => sentence.replace(NOT_DISTURBING, "").trim());

/** The person clearly asks us not to call them. */
export const clearlyAskedInFrench = (words: string): boolean =>
  sentences(words).some((sentence) => clear.test(sentence) && !(INVITES.test(sentence) && !/\b(?:plus|pus|jamais|arretez|cessez)\b/.test(sentence)));

/** Somebody asked for it, perhaps told by a summary. Errs on the side of not calling. */
export const askedInFrench = (words: string): boolean =>
  clearlyAskedInFrench(words) || sentences(words).some((sentence) => loose.test(sentence));

const KEY = "(?:\\d|un|deux|trois|quatre|cinq|six|sept|huit|neuf|zero|l'etoile|etoile|diese|carre)";
const MENU = new RegExp(`\\b(?:appuyez|faites|composez|tapez|pesez|pressez)(?: maintenant)? (?:sur )?(?:le |la )?(?:touche )?${KEY}(?!\\w)`);
const GREETING =
  /\bapres (?:le (?:bip|signal|timbre)|la tonalite)\b|\blaisse[zr] (?:un|votre|nous un) (?:\w+ )?message\b|\bvous etes bien (?:chez|au|aux|a la|sur)\b|\bvous avez (?:bien )?(?:joint|rejoint)\b/;

/** Has the words of a recorded French greeting or menu. A person can say some of them too. */
export const soundsRecordedInFrench = (words: string): boolean => {
  const text = plainFrench(words);
  return MENU.test(text) || GREETING.test(text);
};
/** Without the sentences that name a key: "pour ne plus recevoir d'appels, faites le 2". */
export const withoutFrenchMenus = (words: string): string =>
  words
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => !MENU.test(plainFrench(sentence)))
    .join("\n");

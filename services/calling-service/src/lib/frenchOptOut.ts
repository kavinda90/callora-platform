/**
 * CAL-266 — French requests not to be called again: Callora calls Quebec (D-022).
 * Speech is written down with or without accents, and "ne" is often not said, so
 * both are optional. Two groups, after two failed reviews of finer rules:
 *
 *   clear     a whole clause is a request from a short, strict list, and nothing in
 *             the turn speaks of another time, way, number or person. It ends the
 *             call and blocks the number for every customer.
 *   possible  words for calling or removing next to a refusal. Wide on purpose: it
 *             only marks this customer's lead, and a missed opt-out is worse.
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
const V = "(?:(?:r?appele|recontacte|contacte|telephone|derange|sollicite|harcele|achale|ecoeure|embete|emmerde|gosse|texte)[rz]|joindre|ecrire|ecrivez)";
/** Said to one person. */
const TU = "(?:r?appelles?|recontactes?|contactes?|telephones?|deranges?|achales?|textes?)";
const YOU_CALL = "(?:r?appel|(?:re)?contact|telephon|derang|sollicit|achal|ecriv)i?ez";
const CALLED = "(?:r?appele[er]?|recontacte|contacte|derange|sollicite|harcele|joint|texte)e?s?";
const GONE = "(?:plus jamais|plus|pus|jamais)";
const NO = `(?:${GONE}|pas)`;
const CALLS = "(?:appels?|coups? de (?:fil|telephone)|telephones|sollicitations?|messages?|textos?|contacts?|demarchages?|harcelement)";
const REMOVE = "(?:enleve|retire|raye|supprime|efface|ote|biffe|sorte)[rz]?";
const REMOVE_INF = "(?:enlever|retirer|rayer|supprimer|effacer|oter|biffer|sortir)";
const YOU_REMOVE = "(?:enlev|retir|ray|supprim|effac|ot|biff|sort)iez";
const REMOVED = "(?:enleve|retire|raye|supprime|efface|ote|biffe)e?s?";
const FROM = "(?: (?:de|du|des) (?:(?:la|le|les|votre|vos|cette|ces|toutes) ){0,2}(?:listes?(?: d'appels?)?|bases?(?: de donnees)?|fichiers?|registres?|systemes?))";
const MINE =
  "(?:toutes? )?(?:mon|mes|notre|nos) (?:numeros?(?: de (?:telephone|cellulaire))?|noms?|coordonnees|donnees|informations?|telephone)(?: personnelles)?";
const PLACE = "(?: (?:ici|du tout|jamais|encore|a la maison|chez (?:moi|nous)|(?:a |sur )?ce numero))";
const STOP = "(?:arretez|arrete|cessez|cesse|stoppez|arreter|cesser)";
const NOW = "(?: (?:tout de suite|maintenant|toujours|la))?";
const WE_WANT = "(?:(?:je|on|nous) (?:ne |n')?)?(?:veux|veut|voulons|souhaite|souhaitons|desire|desirons)";
const NICELY = "(?:je (?:voudrais|prefere|prefererais|souhaite|veux)|j'aimerais|nous aimerions|on aimerait)";
/** Before an infinitive. */
const ASK =
  "(?:je (?:vous|te) (?:ai (?:deja )?)?(?:demande|dis|dit) de |merci de |priere de |veuillez |(?:est-ce que )?(?:vous |tu )?(?:pouvez|pourriez|voulez|peux)(?:[- ](?:vous|tu))? |(?:je veux|je voudrais|j'aimerais) |(?:serait-il|c'est|est-ce) possible de )";

const CLEAR = [
  `(?:ne )?${ME}${V} ${NO}${PLACE}?`,
  `(?:ne )?(?:m'|nous |me )${TU} ${GONE}${PLACE}?`,
  `(?:${V}|${TU})${TO_ME} ${NO}${PLACE}?`,
  `(?:n'|ne )?(?:r?appelez|r?appelle|telephonez) ${NO}${PLACE}?`,
  `(?:${ASK})?ne ${NO} (?:${ME})?${V}${PLACE}?`,
  `(?:j'ai|je (?:vous|te) ai (?:deja )?) ?dit de (?:ne )?${NO} (?:${ME})?${V}${PLACE}?`,
  `(?:merci|priere) de pas ${ME}${V}`,
  `(?:inutile|pas besoin|evitez) (?:de |d')${ME}${V}`,
  `(?:il )?(?:ne )?faut (?:plus|pus|pas) ${ME}${V}`,
  `n'essaye[zr]? plus de ${ME}(?:joindre|contacter|r?appeler)`,
  "(?:ne )?communiquez (?:plus|pus|jamais|pas) avec (?:moi|nous)",
  `(?:ne )?m'envoyez (?:plus|pus|jamais|pas) (?:de |d'|vos )${CALLS}`,
  // Stop
  `(?:${ASK})?${STOP}${NOW} (?:de ${ME}|d')${V}${PLACE}?`,
  `(?:${ASK})?${STOP}${NOW} (?:tous |tout |avec )?(?:vos|ces|les|tes|le) ${CALLS}`,
  `(?:${ASK})?${STOP} (?:de communiquer avec (?:moi|nous)|de m'envoyer (?:des |vos |ces )${CALLS})`,
  "(?:arretez|arrete|cessez)(?: (?:ca|tout|tout de suite|maintenant))?|(?:je vous ai (?:deja )?(?:dit|demande)|merci) d'arreter|cessez tout appel",
  `${NICELY} (?:que (?:vous|tu) (?:arretiez|arretes|cessiez)|qu'on arrete) (?:de ${ME}|d')${V}${PLACE}?`,
  `je veux arreter de recevoir (?:vos|ces) ${CALLS}`,
  // I don't want. "Je veux plus d'appels" without "ne" can mean more of them.
  `${WE_WANT} ${NO} (?:jamais )?(?:etre|me faire|nous faire) ${CALLED}`,
  `(?:${NICELY}|je demande (?:a|de)) ne ${GONE} (?:etre ${CALLED}|${ME}faire ${CALLED}|recevoir (?:d'|de |vos |ces )(?:vos |ces )?${CALLS})`,
  `${WE_WANT} ${NO} (?:qu'on|que (?:vous|tu)) (?:${ME})?(?:r?appell?|(?:re)?contact|telephon|derang)\\w*(?: ${NO})?${PLACE}?`,
  `${NICELY} que (?:vous|tu) (?:ne )?${ME}${YOU_CALL} ${NO}`,
  `(?:(?:je|on|nous) (?:ne |n')|ne )(?:veux|veut|voulons|souhaite|souhaitons|desire|desirons) ${NO} (?:jamais )?(?:(?:recevoir|avoir) )?(?:de |d'|vos |ces |ce genre d'|aucun )(?:vos |ces )?${CALLS}(?: de (?:vous|votre part))?`,
  `(?:je|on|nous) (?:veux|veut|voulons) (?:pus (?:d'|de )|(?:plus|pas) (?:recevoir )?(?:de )?(?:vos|ces) |pas d')${CALLS}|(?:je|on|nous) (?:veux|veut|voulons) plus (?:d'|de )${CALLS} de (?:vous|votre part)`,
  `${WE_WANT} recevoir aucun ${CALLS}`,
  `${WE_WANT} ${NO} (?:entendre parler de vous|etre (?:sur|dans) (?:votre|vos|cette) listes?)`,
  "(?:plus|pus) (?:jamais )?(?:d'|aucun )appels?|pas (?:d'appels|de sollicitation)",
  // Remove me
  `${REMOVE}${TO_ME}(?: tout de suite)?${FROM}?`,
  `${ASK}${ME}${REMOVE_INF}${FROM}?`,
  `(?:${ASK})?${REMOVE} ${MINE}${FROM}?|(?:oubliez|perdez) ${MINE}|merci d'(?:enlever|effacer) ${MINE}${FROM}?`,
  `${NICELY} que vous (?:${ME}${YOU_REMOVE}|${YOU_REMOVE} ${MINE})${FROM}?`,
  `${NICELY} (?:etre ${REMOVED}|sortir)${FROM}?`,
  `(?:mettez|inscrivez|ajoutez)(?:${TO_ME}| ${MINE}) (?:sur|dans|a) (?:la|votre) liste (?:d'exclusion|noire|rouge|des numeros exclus|(?:des (?:gens|numeros) |de )?(?:a )?ne pas (?:r?appeler|contacter))`,
  `(?:desabonne[zr]?|desinscri(?:s|vez))${TO_ME}${FROM}?|(?:${ASK})(?:me|nous) (?:desabonner|desinscrire)${FROM}?`,
  // Peace, consent
  `(?:laisse[zr]?|fiche[zr]?|fou(?:s|tez)|sacre[zr]?|lache[zr]?)${TO_ME} (?:tranquilles?|la paix|en paix|patience)|lache[zr]${TO_ME}`,
  "je (?:retire|revoque|annule) mon consentement|je (?:ne )?consens pas a (?:ces|vos) appels|vous (?:n')?avez pas mon consentement",
  `je (?:vous|te) interdis de ${ME}${V}|je (?:ne )?vous autorise pas a ${ME}${V}|vous (?:n')?avez pas le droit de ${ME}${V}`,
  "je (?:vais|veux) (?:vous bloquer|bloquer votre numero)|je (?:vous|te) bloque",
  `j'en ai (?:marre|assez) de vos ${CALLS}|je refuse (?:vos|ces) ${CALLS}`,
];
const BEFORE =
  "(?:(?:non|ok|bon|bonjour|ecoutez|madame|monsieur|merci|desolee?|euh|alors|la|mais|et|pis|c'est) ?){0,4}";
const AFTER =
  "(?: (?:merci(?: beaucoup)?|(?<!\\bpas )(?:madame|monsieur)|bonne (?:journee|soiree)|au revoir|bye|c'est (?:clair|compris|assez|tout)|une fois pour toutes|(?:ca|cela) (?:ne )?(?:m'|nous )interesse pas|(?:moi )?je (?:ne )?suis pas interessee?|on (?:n')?est pas interesses?)){0,3}";
const clear = new RegExp(`^ ?${BEFORE}(?:${CLEAR.join("|")})${AFTER} ?$`);

/** Another time, way, number or person, or they will call themselves. */
const BUT = new RegExp(
  [
    "\\b(?:r?appelez|r?appelle|contactez|ecrivez|ecris|textez)[- ](?:moi|nous)\\b(?! (?:plus|pus|pas|jamais)\\b(?! (?:tard|tot|la|le|au|vers|en)\\b))",
    "\\bje (?:vais|peux|vous|te) (?:(?:vous|te) )?(?:r?appeler|r?appelle|recontacter?|ecrire|ecris|reviens|revenir)\\b",
    "\\b(?:aujourd'hui|demain|matins?|midi|soirs?|apres-midi|semaines?|mois|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|avant|heures?|minutes?|moment|instant)\\b|\\bpas tout de suite\\b|\\bplus tard\\b",
    "\\bcourriels?\\b|\\be-?mails?\\b|\\bpar ecrit\\b|(?<!')\\benvoyez\\b|\\b(?:nouveau|autre|bon) numero\\b|\\bcelui|\\bprenez\\b|\\bje vous en donne\\b|\\bappelez (?:au|le|la)\\b",
    "\\brendez-vous\\b|\\bon peut\\b|\\bje vais prendre\\b",
  ].join("|"),
);
/** About customers of theirs or what our product does, not about themselves. */
const IN_GENERAL =
  /\b(?:si|quand|lorsque) (?:quelqu'un|un|une|on|le|la|les|mes|nos)\b|\b(?<!\b(?:de|dans) )(?:votre|le) (?:robot|systeme|produit|logiciel|outil|ia)\b|\best-ce que vous (?:arretez|supprimez|effacez)\b/;
/** "You're not disturbing me", "no problem", "call me later", "my name isn't Jean". */
const FRIENDLY = [
  /\b(?:vous|tu|ca|cela) (?:ne )?(?:me |nous |m')?derange[zs]? (?:pas|jamais|aucunement)\b/g,
  /\bpas de (?:problemes?|soucis?|troubles?)\b|\bpas trop tard\b/g,
  /\bplus (?:tard|tot|facilement|souvent|vite|rapidement|vers|(?:la semaine|le matin|le soir|l'apres-midi|au debut|a la fin)\b)/g,
  /(?<!qu')\b(?:je|il|elle|on) (?:ne )?[ms]'appelle(?: (?:pas|plus))?\b/g,
];

const CALLING = "(?:(?:[mnldt]'|qu')?(?:r?appel(?:er|ez|le|les|ee?s?|iez|ait)|(?:re)?contacte\\w*|telephone[rz]?|derange\\w*|harcel\\w*|achal\\w*|texte[rz]|joindre))";
const FEW = "(?:[\\w'-]+,? ){0,3}";
const possible = new RegExp(
  [
    `\\b${CALLING}(?:[- ](?:moi|nous))? (?:plus|pus|pas|jamais)\\b`,
    `\\b(?:ne|de|a) (?:plus|pus|pas|jamais) ${FEW}${CALLING}\\b`,
    `\\b(?:veu\\w+|voul\\w+|souhait\\w+|desir\\w+|faut|droit|autoris\\w+|consent\\w+|besoin) (?:plus|pus|pas|jamais)? ?${FEW}(?<!\\bpour )${CALLING}\\b(?<=\\b(?:plus|pus|pas|jamais) .{0,60})`,
    `\\b(?:arret|cess|stopp|evit|interdi|inutile|n'essay|refus)\\w* ${FEW}(?:de |d')?${FEW}${CALLING}\\b`,
    `\\b(?:pas|plus|jamais) (?:le droit|mon consentement)\\b|\\b(?:pas|jamais) (?:donne|consenti)\\b|\\b(?:retir|revoqu|annul)\\w* (?:mon|son|leur|notre) consentement\\b`,
    `\\b(?:arret|cess)\\w* ${FEW}(?:vos|ces|les|tes|tout|des) ${CALLS}\\b`,
    `\\b(?:veux|veut|voulons) (?:pas|plus|pus) (?:recevoir |avoir )?(?:de |d')?(?:(?:vos|ces|autres) )${CALLS}\\b|\\bpas recevoir d'(?:autres )?appels?\\b|\\brecevoir d'autres appels\\b`,
    `^ ?(?:non,? |merci,? )*(?:pas d'|aucun |plus aucun )appels?(?= ?(?:,|merci|$))|\\b(?:refuse|marre|assez|tannee?s?|fatiguee?s?) de recevoir (?:vos|ces|des) ${CALLS}\\b`,
    "\\bcommuniquer avec (?:moi|nous)\\b(?<=\\b(?:plus|pus|pas|jamais) communiquer avec (?:moi|nous))|\\bimportuner\\b|\\brelancez (?:plus|pus|pas)\\b|\\bnumero soit (?:retire|enleve|efface|supprime)\\b",
    "\\bqu'on (?:ne )?(?:m'|nous )(?:r?appelle|contacte) (?:plus|pus|pas|jamais)\\b|\\boubliez[- ](?:moi|nous)\\b|\\bcrtc\\b|\\bj'appelle la police\\b|\\bfaire une plainte\\b",
    `\\b(?:ne|n') ?(?:veu\\w+|voul\\w+|souhait\\w+|desir\\w+) ${FEW}(?:de |d'|vos |ces |aucun )${CALLS}\\b(?! (?:manques?|indesirables?)\\b)`,
    `\\b(?:veux|veut|voulons) (?:pas|pus|aucun|plus recevoir) ?(?:de |d'|vos |ces )?${CALLS}\\b(?! (?:manques?|indesirables?)\\b)|\\bne (?:plus|pas) recevoir (?:de |d'|aucun )${CALLS}\\b(?! (?:manques?|indesirables?)\\b)`,
    `\\b(?:accept|refus|pas|plus)\\w* ${FEW}(?:sollicitations?|demarchages?)\\b|\\bplus rien recevoir\\b|\\b(?:du|de|le|au) harcelement\\b|\\bporte(?:r|rai)? plainte\\b(?! contre)|\\bentendre parler de vous\\b|\\b(?:plus|pus) vous entendre\\b`,
    // Removing. French forms only: "retire" and "base" are English words too.
    `\\b(?:enlev|effac|supprim|biff)\\w* ${FEW}(?:mon|son|notre|leur|ce|le) (?:numero|nom)\\b|\\b(?:retirer|retirez|retiriez|retire|oubliez|perdez) ${FEW}(?:mon|son|notre|leur) (?:numero|nom)\\b`,
    `\\b(?:enlev|effac|supprim|biff|desabonn|desinscri)\\w*[- ](?:moi|nous)\\b|\\bretire[rz][- ](?:moi|nous)\\b|${ME}(?:enlev|effac|supprim|biff)\\w*|${ME}(?:oter|rayer)\\b|\\b(?:me|nous) retir(?:er|iez)\\b`,
    `\\b(?:enlev|effac|supprim|biff|retir|sort|ray)(?:e|er|ez|ee|es|ees|iez|ir)\\b ${FEW}(?:de|des) (?:(?:la|votre|vos|notre|leur|cette) )(?:liste|registre|base de donnees|systeme)s?\\b(?! de (?:prix|clients?|pieces|invites))`,
    "\\b(?:desabonne[rz]?|desinscrire)\\b|\\bliste (?:d'exclusion|noire|rouge|(?:nationale )?(?:de |des )?numeros (?:de telecommunications? )?exclus)\\b(?<!\\brespect.{0,60})|\\bbloctel\\b|\\bne pas (?:r?appeler|contacter)\\b",
    "\\b(?:laisse|laissez|laissiez)[- ](?:moi|nous)? ?(?:tranquilles?|en paix)\\b|\\b(?:me|nous) laiss\\w+ (?:tranquilles?|en paix)\\b|\\bla paix\\b",
    "\\b(?:arretez|cessez|arretes|d'arreter|ca arrete|ca cesse)(?= ?(?:[,;]|$)| (?:madame|monsieur|merci|ca|tout|la)\\b)",
    "\\b(?:vous|te) bloque[rz]?\\b(?! (?:une?|la|le|du|des)\\b)|\\bbloque[rz]? votre numero\\b|\\b(?:marre|assez|tannee?s?|fatiguee?s?) (?:de |d')(?:vos|ces|etre appele)",
  ].join("|"),
);
/** "Not today, call me tomorrow" asks for a call. Not if they also say stop. */
const CALL_ME = /\br?appel(?:ez|le)[- ](?:moi|nous)\b(?! (?:plus|pus|pas|jamais)\b)/;
const FOR_GOOD = /\b(?:plus|pus|jamais|arret\w+|cess\w+|enlev\w+|retir\w+|liste|tranquilles?)\b/;

const friendlyGone = (text: string): string => FRIENDLY.reduce((rest, words) => rest.replace(words, ""), text);

/** The person clearly asks us not to call them. */
export const clearlyAskedInFrench = (words: string): boolean =>
  plainFrench(words)
    .split("\n")
    .some(
      (turn) =>
        !BUT.test(turn) &&
        !IN_GENERAL.test(turn) &&
        turn.split(/[.!?\u2026,;:]+| (?:et|pis|mais|car|sinon|parce que) /).some((clause) => clear.test(clause)),
    );

/** Somebody may have asked for it, perhaps told by a summary. Errs on the side of not calling. */
export const askedInFrench = (words: string): boolean =>
  clearlyAskedInFrench(words) ||
  plainFrench(words)
    .split(/[.!?\u2026\n]+/)
    .map(friendlyGone)
    .some((sentence) => !IN_GENERAL.test(sentence) && possible.test(sentence) && !(CALL_ME.test(sentence) && !FOR_GOOD.test(sentence)));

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

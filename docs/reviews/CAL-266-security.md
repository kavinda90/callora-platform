# CAL-266 security review: French opt-outs

**Verdict: FAIL** (BLOCK in our usual words): fix findings 1 to 4 before merging. All are small.

Branch `cal-266-french-opt-outs`, commit 7eddf38, reviewed 2026-12-28 against `origin/main`.
*Run* = tried here. *Read* = by reading only. The phrases are the reviewer's own, not real calls, and no native speaker checked them.

The idea is right, and it catches many opt-outs that `main` misses. But some very polite sentences now end the call and block the number for every customer,
some opt-outs are taken for a recording, two English results changed, and several plain French opt-outs are still missed.

"FR" below is `services/calling-service/src/lib/frenchOptOut.ts`.

## Findings

### 1. High: "Vous ne me dérangez pas" blocks the number for everybody
FR:32, 33, 39, 40, 42 to 45, 49, 51, 52, 56 to 58 (*Run*)

"You're not disturbing me", a common answer to "Est-ce que je vous dérange?", counts as a clear opt-out. The call ends and the number goes on the shared list.
So do "Ne m'appelez pas avant lundi", "On ne veut pas d'appels le soir" and other sentences about a time, a channel or somebody else. List B has them.
The causes: "pas" and "jamais" count like "plus"; "vous ... pas" is read as an order; the exceptions are a short list of words; and nothing checks who the sentence is about.

*Fix:* never match "(vous|tu) (ne) me dérange(z) pas/jamais". After "pas", don't treat it as clear when a time, a channel or a name follows
(avant, le matin, demain, aujourd'hui, tout de suite, trop, sur, par, pour), nor "pas de problème / souci / trouble". Move sentences about other people, and "arrête les appels" without an order,
to the less clear group. "Lâchez-moi" should be clear only at the end of a sentence or before "avec".

### 2. High: a real person's opt-out is taken for a recording
FR:81 and 82, used at `services/calling-service/src/services/callSignals.ts:157`, `:206` and `:279` (*Run*)

"Vous êtes bien gentil mais enlevez mon nom de la liste" is taken for a greeting because of "vous êtes bien". The same happens with "vous avez joint" and any mention of "boîte vocale".
The live call goes on. The finished call marks only this customer's lead, so other customers can still call.
**English and Spanish are affected too:** "Vous avez joint Marc. Stop calling here" and "C'est ma boîte vocale, remove me from your list" were clear on `main` and are now ignored live.

*Fix:* require "vous êtes bien chez / au / à la / sur"; drop "boîte vocale" alone, or require "vous êtes dans / sur la boîte vocale de". Extend `PERSONAL` with "arrêtez / cessez", "enlevez / retirez mon", "laissez-moi", "je (ne) veux".
Apply the English `PERSONAL` to French recordings as well.

### 3. Medium: English "touch base" marks the lead do-not-call
FR:66 (*Run*)

`ray\w*`, `retir\w*` and `effac\w*` followed within 60 characters by "base" match English. The summary "Raymond booked a demo and will touch base next week" was BOOKED on `main` and is now NOT_INTERESTED;
the lead is marked do-not-call, for this customer only. "Retired ... touch base" does the same.

*Fix:* list the French verb forms instead of `\w*`, and accept "base" only as "base de données" or after "votre / vos / la / notre". Add both sentences as tests.

### 4. High: plain French opt-outs are still missed
FR:32 to 58 and 62 to 69 (*Run*)

Of 508 phrasings, 264 were clear, 12 marked only the lead, and 232 weren't recognised at all. Some of the 232 are only hints or insults, and a few are garbled on purpose, but many are plain requests: list A.
`main` misses them too, so this branch doesn't make it worse, but the backlog would call the matter done.

*Fix:* add the groups in list A, first the ones marked *. If the rest waits, file it as a backlog item that must be done before calls to Quebec.

### 5. Medium: some ways of writing are missed
FR:13 and FR:12 (*Run*)

Only two curly apostrophes are handled. With U+02BC, an acute accent, a backtick, a prime, a space or nothing in place of the apostrophe ("m appelez", "mappeler"), nothing matches. Nor do the hyphens U+2011 and U+2013, or "œ" in "écœurer".
Which of these our speech-to-text writes was not checked. An opt-out split over two turns ("Ne m'appelez" / "plus") is missed as well.
*Fix:* turn all of these into `'`, `-` and `oe` in `plainFrench`, and allow `m'`, `m ` or `m` before the verbs.

### 6. Low: some recorded menus count as a person
FR:81 (*Run*)

"Pesez le 2", "pressez le 2", "appuyez maintenant sur le 2", "faites maintenant le 2" and "appuyez sur l'étoile" aren't seen as a menu. "Pour être retiré de notre liste, pesez le 2" then blocks the number for everybody,
except in a finished call that Vapi reports as voicemail.
*Fix:* add "pesez / pressez", an optional "maintenant", "la touche" and "l'étoile".

## A. Missed: not recognised at all
- * **Polite, "ne plus" without "me":** merci / prière / veuillez ne plus appeler; veuillez ne plus appeler ce numéro; j'ai dit de ne plus appeler
- * **Don't call back:** merci de ne pas me rappeler; merci de ne pas rappeler; rappelez pas; rappelez plus; inutile de me rappeler; pas besoin de me rappeler
- * **No "ne" and no pronoun:** appelez plus; appelez plus ici; appelez pus ici; téléphonez plus; appelez plus ce numéro
- * **Said to "tu":** appelle-moi plus; rappelle-moi plus; n'appelle plus; ne me dérange plus; ne me contacte plus; tu m'appelles plus; "non ne m'appelle plus" (no comma)
- * **A word in between:** arrêtez donc / tout de suite / s'il vous plaît de m'appeler; cessez immédiatement vos appels; cessez immédiatement de m'appeler; ne m'appelez vraiment plus; laissez-moi donc tranquille; enlevez-moi donc de votre liste
- * **List:** je (ne) veux plus être sur votre liste; je veux sortir de votre liste; je veux être retiré; pouvez-vous m'enlever; je veux que vous enleviez mon numéro; j'aimerais que vous retiriez mon numéro; effacez le numéro; supprimez toutes mes données; oubliez / perdez mon numéro
- * **No calls:** pas d'appels; plus aucun appel; je ne veux plus jamais recevoir d'appels; je ne veux plus avoir d'appels; je ne veux recevoir aucun appel; je ne veux plus recevoir ce genre d'appels; je veux arrêter de recevoir vos appels; je veux pus d'appels
- * **Just "stop":** arrêtez; non arrêtez; arrêtez ça; je vous ai dit d'arrêter (the English "stop" counts)
- **It has to stop:** (il) faut plus m'appeler; je préfère / j'aimerais que vous ne m'appeliez plus; je veux plus que vous appeliez ici; je vous ai dit de ne pas m'appeler; n'essayez plus de me joindre; évitez de m'appeler
- **Contact:** ne communiquez plus avec moi; cessez de communiquer avec moi; je ne veux plus de contact; ne m'écrivez plus; ne m'envoyez plus de messages; arrêtez de m'envoyer des textos
- **Soliciting:** pas de sollicitation; on veut pas de sollicitation; je ne veux plus de démarchage; je refuse le démarchage téléphonique
- **Consent and lists:** j'ai jamais donné mon consentement; j'ai pas donné mon consentement (without "n'"); je ne consens pas à ces appels; je suis sur la liste des numéros exclus; je suis sur Bloctel; mettez-moi sur la liste des gens à ne pas appeler; mettez-moi sur votre liste noire
- **Quebec:** achale-moi pas; arrêtez de me gosser; sacrez-moi la paix; sacrez-moi patience
- **Fed up:** j'en ai marre / assez de vos appels; je suis tanné de vos appels; arrêtez de m'embêter / m'emmerder; arrêtez le harcèlement; je vais porter plainte; je vous bloque

Marked for this customer only, although clear: je veux que vous m'enleviez de votre liste; j'aimerais que vous me retiriez de votre liste; ajoutez / mettez mon numéro sur la liste d'exclusion; je me désabonne; on veut plus d'appels de vous.

## B. Wrongly clear: ends the call and blocks the number for everybody
- **Politeness:** vous ne me dérangez pas (du tout); vous me dérangez pas; vous nous dérangez pas, allez-y; vous pouvez me rappeler pas de problème; appelez-moi pas de problème (these two only without a comma)
- **Another time:** ne m'appelez pas avant lundi; ne me rappelez pas aujourd'hui, rappelez-moi demain; ne m'appelez pas le matin; ne nous appelez pas le vendredi; ne me rappelez pas tout de suite; je veux pas être contacté tout de suite; laissez-moi tranquille deux minutes, je vous reviens; on ne veut pas d'appels le soir
- **Another way:** ne m'appelez pas sur mon cellulaire, appelez au bureau; ne me contactez pas par courriel, le téléphone c'est mieux; vous pouvez me contacter plus facilement par courriel; rappelez-moi plus vers midi
- **Names and titles:** ne m'appelez pas Jean, appelez-moi Marc; ne m'appelez pas docteur (a person's own name, "Je m'appelle Pascal", is fine)
- **Somebody else:** n'appelez pas mon collègue, appelez-moi; mon patron ne veut pas être dérangé en ce moment; les clients ont arrêté de nous appeler; si quelqu'un ne veut pas être rappelé, comment ça marche; un client m'a demandé d'être retiré de la liste
- **Complaints:** ça fait longtemps que vous ne m'appelez plus; pourquoi est-ce que vous ne m'appelez plus; vous ne nous appelez jamais
- **Business:** le robot arrête les appels quand on veut; votre produit arrête les sollicitations; on arrête les appels à cinq heures; nous ne voulons pas d'appels manqués; on cherche à ne plus recevoir d'appels indésirables; cet article doit être supprimé de la base; ça peut être enlevé de la liste de prix; est-ce que votre système peut bloquer ce numéro; est-ce que vous supprimez mes données après l'essai; effacez ce numéro, je vous en donne un autre; retirez mon nom du devis; désabonnez-moi de l'infolettre mais appelez-moi
- **Idioms:** lâchez-moi pas; lâchez-moi ça par courriel; enlevez-moi du stress; sortez-moi de là un bon prix
- **Consent:** je n'ai pas donné mon consentement encore, il faut que je lise le contrat

## C. Opt-outs taken for a recording
- Vous êtes bien gentil mais enlevez mon nom de la liste / laissez-moi tranquille / je ne veux plus recevoir d'appels
- Vous êtes bien fatigants, arrêtez vos appels
- Vous avez joint une résidence privée, cessez vos appels; vous avez joint un cellulaire, retirez-moi
- Ma boîte vocale est pleine de vos messages, enlevez mon nom de la liste
- Vous avez joint Marc. Stop calling here; vous avez joint la mauvaise personne, do not call; vous avez joint Marc, no me llame más
- Arrêtez de laisser des messages sur ma boîte vocale (this one isn't recognised at the end of the call either)

## What is fine
- **Our own lines** (*Run*): "AI", "Assistant" and "Bot" lines don't count, in labelled text, on one line, or as a list of turns; live, only the `user` role is read (*Read*). An unknown label such as "Agent IA:" counts as the person, as before.
- **English and Spanish otherwise** (*Run*): 5,480 pieces of text from the service's existing tests give the same answer before and after, except the four new French ones. No English text tried was wrongly *clear*. The changes are findings 2 and 3.
- **Speed** (*Run*): 45 repeated pieces, with two endings, up to 200,000 characters: at most about 10 ms for each pattern. Reading them shows no unlimited repeats inside each other. This is not a proof.
- **Isolation, secrets, logs** (*Read*): no new query, key or log line. The lead is still updated within its own organisation.

## What was run
Copies of the branch's and `main`'s files in a new temporary folder: 508 opt-outs, about 200 ordinary sentences and names, 45 greetings and lines that sound like one, apostrophes, speaker labels, English sentences and long text.
The service's own tests pass (1,324). No server, database or vendor was used, and no real speech-to-text output was seen.

## Summary
This is a needed step: French opt-outs weren't recognised before. But today a friendly "vous ne me dérangez pas" would hang up on the person and block them for all customers, while "vous êtes bien gentil, mais enlevez mon nom" would be ignored during the call.
Fix findings 1 to 4, add the phrases above as tests, and ask a Quebec French speaker to read the lists. Then it can be reviewed again quickly.

## After the review (main session)

The French part was rewritten: each sentence is now judged alone, and the lists above are tests.

- **1, friendly sentences:** fixed. Every phrase of list B is no longer a clear request. Some of them still mark this customer's lead ("Vous ne m'appelez plus"), or nothing.
- **2, taken for a recording:** fixed. Next to the words of a greeting, a request in French, English or Spanish now counts. Only sentences that name a key are left out.
- **3, "touch base":** fixed. "Base" counts only in "base de données", and only French verb forms do.
- **4, missed requests:** the starred groups of list A and most others are added. A person from Quebec still has to check them, with real calls (CAL-272).
- **5, spelling:** fixed for apostrophes, hyphens, œ and "m appelez". A request split over two turns is open (CAL-272).
- **6, menus:** fixed.

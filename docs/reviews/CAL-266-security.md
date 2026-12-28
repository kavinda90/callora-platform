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

## Recheck

**Verdict: FAIL** (BLOCK): the examples from the first review are mostly right now, but phrases that weren't in it do as badly as before.

Commit b95f3fe, 2026-12-28. Everything above is about the first version (7eddf38), and so are its line numbers. All of this was *Run*, unless it says otherwise.

### Counts
"Clear" ends the call and blocks the number for everybody. "Lead" marks only this customer's lead. "None" is not recognised. Results are for a finished call.

| Phrases | `main` | First version | Now |
|---|---|---|---|
| 508 opt-outs from the first review | 1 clear, 507 none | 264 clear, 12 lead, 232 none | **383 clear, 20 lead, 105 none** |
| 407 **new** opt-outs | 0 clear, 407 none | 228 clear, 11 lead, 168 none | **230 clear, 12 lead, 165 none** |
| 200 ordinary sentences from the first review | 0 clear | 136 wrongly clear | **22 wrongly clear**, 19 lead |
| 257 **new** ordinary sentences | 0 clear | 111 wrongly clear | **129 wrongly clear**, 7 lead |
| 9 introductions with a name | 0 clear | 0 clear | 0 clear |

The new lists were written to be difficult, so these are not the shares to expect in real calls. About 30 of the 129 can be argued about: "Arrêtez", "Pas d'appels" or "Lâchez-moi" alone count on purpose,
and "je veux plus recevoir d'appels" can mean both things in writing. What the table does show is that the patterns learned the first lists and little else.

### Settled
- **Finding 2, taken for a recording:** all of list C is clear now, except the last line (still not recognised, and doubtful). The English and Spanish requests after a French greeting are clear again, as on `main`.
- **Finding 3, "touch base":** settled. 5,489 texts from the existing tests give the same answer as on `main`, except the French ones. No English or Spanish text tried changed.
- **Finding 5, ways of writing:** settled for the usual apostrophes, hyphens and "œ". Split turns are in CAL-272.
- **Finding 6, recorded menus:** settled for the forms listed.
- "Vous ne me dérangez pas" is fine in every form tried.
- **Speed:** 200,000 characters take 20 ms at most for each check, and about 0.1 second for the whole finished call. **Our own lines** still never count. The service's tests pass (1,476) and it typechecks.

### Still open

**R1. High: ordinary sentences are still clear (finding 1).** `services/calling-service/src/lib/frenchOptOut.ts:46-111` (`END`, `MORE`, `STOP`, `CLEAR`) and `:130` (`INVITES`)
These hang up on somebody who wants to talk, and block the number for every customer:
- **They will call us, or stay:** ne me rappelez pas, je vais vous rappeler; ne m'appelez pas, écrivez-moi un courriel; pas besoin de me rappeler, je vais prendre le rendez-vous maintenant; inutile de me rappeler, on peut régler ça maintenant
- **Another time or way:** rappelez-moi plus la semaine prochaine; appelez-moi plus le matin; vous pouvez me rappeler plus au début du mois; merci de ne pas m'appeler le matin; veuillez ne pas appeler le vendredi; je vous demande de ne pas me rappeler avant mardi; ne m'appelez plus à ce numéro, mon nouveau numéro c'est...; arrêtez de me texter, appelez-moi; je ne veux plus recevoir de messages vocaux, envoyez un courriel
- **Somebody else:** j'ai demandé à la banque d'arrêter de m'appeler; mes clients vont pas arrêter de m'appeler; mon fournisseur ne me rappelle plus; mon fils m'appelle plus; mon patron m'a dit d'arrêter de fumer; je vais porter plainte contre mon ancien fournisseur; je me désabonne de mon ancien logiciel
- **About our product:** quand un client dit ne m'appelez plus, qu'est-ce que votre robot fait; si quelqu'un dit enlevez-moi de votre liste, qu'est-ce qui se passe; est-ce que vous arrêtez de m'appeler si je signe; on ne veut plus d'appels de clients fâchés; je veux pas de publicité, je veux des clients; vous avez reçu des appels? Non, pas d'appels
- **Other meanings:** je vous bloque une heure jeudi; je vais vous bloquer une plage horaire; je veux vous signaler un problème; je vais vous signaler une erreur dans votre site; ne m'appelez plus Madame Roy, c'est Madame Gagnon; effacez mon numéro et prenez celui-ci; enlevez mon nom et mettez celui de ma femme; oubliez mon numéro, prenez celui du bureau

**R2. High, legal: obvious opt-outs are still missed (finding 4).** Same file, `:56` (`CLEAR`) and `:113` (`LOOSE`)
Not recognised at all, not even for this customer:
- **Stop:** arrêtez, madame; arrêtez, arrêtez; écoutez, arrêtez; ça suffit, arrêtez; merci d'arrêter; je vous ai déjà demandé d'arrêter; je veux que ça arrête; cessez tout appel; c'est du harcèlement
- **Don't call here:** n'appelez plus à la maison; n'appelez plus chez moi; arrêtez d'appeler à la maison; arrêtez d'appeler sur mon cellulaire; arrêtez de l'appeler (a relative, or somebody who died); n'essayez plus de m'appeler; merci de pas me rappeler; je vous ai déjà dit de pas m'appeler
- **List:** je vous demande de me retirer de votre liste; je vous demande de retirer mon numéro; je vous ai déjà demandé de m'enlever de la liste; serait-il possible de me retirer de votre liste; est-ce qu'on peut enlever mon numéro; j'aimerais qu'on m'enlève de la liste; je veux me faire enlever de la liste; je veux que mon numéro soit retiré de votre liste; merci d'enlever mon numéro; enlevez-moi de votre système; retirez-moi de votre base; comment faire pour me désabonner
- **They want peace:** j'aimerais qu'on arrête de m'appeler; je veux que tu arrêtes de m'appeler; je veux que vous me laissiez tranquille; non merci, plus d'appels; je veux aucun appel; je veux plus rien recevoir de vous
- **Permission:** je vous interdis de m'appeler; je ne vous autorise pas à m'appeler; vous n'avez pas le droit de m'appeler; vous n'avez pas mon consentement; je n'ai jamais consenti à recevoir des appels
- **Soliciting:** nous n'acceptons pas les appels de sollicitation; on veut pas de sollicitation
- **Without a comma:** ne me rappelez pas madame; ne me rappelez pas ça m'intéresse pas; ne rappelez pas bonne journée. With a comma they are clear.

`main` misses all of these too. But the first version found 89 phrases (of the 915) as clear that are now only "lead" or "none", such as "je vous demande de me retirer de votre liste" and "n'appelez plus à la maison".

**R3. Medium: `INVITES` cancels real requests.** Same file, `:130` and `:139`
A sentence with "pour nous appeler" or "pouvez me contacter" is not an opt-out, whatever else it says, unless it has "plus", "jamais", "arrêtez" or "cessez". So "Enlevez-moi de votre liste, on vous a pas donné la permission pour nous appeler"
and "Ne me rappelez pas, vous pouvez me contacter par écrit seulement" are not recognised at all.

**R4. Low: French after English greeting words.** `services/calling-service/src/services/callSignals.ts`, `isRecording`
"Please leave a message, ne m'appelez plus" and "You have reached Marc, arrêtez de m'appeler" are still taken for a recording; the finished call marks only the lead. The new check works only after French greeting words.

### Suggested way out
More exceptions, phrase by phrase, will not settle R1 and R2. Make the two groups do different work:
1. **Clear: small and strict.** Only when the main request is the whole sentence, or is followed by a short closed list (merci, madame, s'il vous plaît, bonne journée, ça m'intéresse pas). Anything with a time, another way to reach them, "je vais vous rappeler", another person as the subject, or a question about our product is not clear.
2. **Less clear: wide.** Any sentence with a word for calling, texting or disturbing next to "ne / plus / pas / jamais / arrêter / cesser / interdire / droit / consentement", or a word for removing next to "moi / me / numéro / nom / liste", marks this customer's lead. Leave out only the clearly friendly ones ("vous ne me dérangez pas", "rappelez-moi plus tard").
   A mistake here costs one customer one lead. Today many requests fall through to nothing.
3. A sentence that `INVITES` matches should fall to "less clear", never to nothing. That settles R3.
4. Keep some phrases out of the tests' author's sight: let the person of CAL-272 bring their own, and count how many are right.

With 1 to 3, what remains can wait for CAL-272, as long as that stays required before the first real call to Quebec.

### Summary of the recheck
The recording and English problems are solved, and the known phrases are much better. But a person who says "ne me rappelez pas, je vais vous rappeler" is still cut off and blocked for all customers, and "je vous demande de me retirer de votre liste" still does nothing.
Both come from judging by long lists of exact phrases. A strict first group and a wide second group is a smaller piece of code and the safer one.

## After the recheck (main session)

Rebuilt in two groups, as suggested: a small, strict one that blocks the number for everybody, and a wide one that marks only this customer's lead. The lists of both reviews are tests. Before calls to Quebec, a person from there still brings their own phrases (CAL-272).

## Second recheck

**Verdict: PASS WITH NOTES.** It can be merged. N1 and N2 are a few words each and best fixed in this branch; that needs tests, not another review. CAL-272 stays required before the first real call to Quebec.

Commit ba519c4, 2026-12-28. Line numbers are of that commit. Everything was *Run*, on copies in a new temporary folder and with the service's tests.
The third set was written before the reviewer opened the new code: everyday sentences with normal punctuation, not hard on purpose.

### Counts
Results are for a finished call. "Before" is b95f3fe.

| Phrases | Before: clear / lead / none | Now: clear / lead / none |
|---|---|---|
| 508 opt-outs, first set | 383 / 20 / 105 | **331 / 110 / 67** |
| 407 opt-outs, second set | 230 / 12 / 165 | **213 / 129 / 65** |
| 104 everyday opt-outs, **fresh** | 74 / 1 / 29 | **60 / 35 / 9** |
| 200 ordinary sentences, first set | 22 / 19 / 159 | **4 / 103 / 93** |
| 257 ordinary sentences, second set | 129 / 7 / 121 | **23 / 138 / 96** |
| 100 everyday business sentences, **fresh** | 0 / 1 / 99 | **0 / 5 / 95** |
| 9 introductions with a name | 0 / 0 / 9 | 0 / 0 / 9 |

The first two ordinary sets are full of sentences that look like opt-outs, so half of them marking a lead was expected.

### Settled
- **R1:** no everyday sentence ends the call or blocks a number any more. All examples listed under R1 are off the clear list, except "vous avez reçu des appels? Non, pas d'appels".
- **R2:** every opt-out listed there is recognised now: 29 clear, 16 lead. Others that are still missed are in N2.
- **R3 and R4:** settled. A French request after an English greeting is clear.
- **English and Spanish:** 5,490 texts from the existing tests give the same answer as on `main`, except the French ones. Six made-up lines that mix English or Spanish with a French word ("I contacted plus one other") now mark a lead; none is clear.
- **Speed:** 200,000 characters take 30 ms at most for each check, and about 0.1 second for a finished call. **Our own lines** never count. 1,567 tests pass and it typechecks.

### Notes

**N1. Medium: "pas besoin" of anything marks the lead do-not-call.** `services/calling-service/src/lib/frenchOptOut.ts:134`
The pattern takes "pas / plus / jamais" and "besoin" with nothing about calls after it. "On n'a pas besoin de réceptionniste", "Pas besoin de facture" and "Vous avez pas besoin de m'envoyer de contrat, je signe" all mark the lead.
If that call also booked a meeting, its result changes from BOOKED to NOT_INTERESTED (`callOutcome.ts:156`). These are everyday words, and one sentence in a whole call is enough.
*Fix:* drop "besoin" from line 134. Tried here: "pas besoin de me rappeler" stays clear and "plus besoin de m'appeler" still marks the lead; keep tests for them, and one for a booked call with "pas besoin de facture".

**N2. Medium, legal: a few plain opt-outs are still not recognised at all.** `frenchOptOut.ts:128-148`
- **No calls:** je veux pas recevoir d'appels; je ne veux pas recevoir d'autres appels; je veux pas d'autres appels de vous; pas d'appel, s'il vous plaît; aucun appel, s'il vous plaît; je refuse de recevoir ces appels; je veux plus avoir de vos appels; je suis tanné de recevoir vos appels
- **The register by its real name:** je suis (inscrit) sur la liste **nationale** des numéros exclus / des numéros de télécommunication exclus. The word "nationale" breaks the match; without it the lead is marked.
- **Contact:** veuillez ne plus communiquer avec moi; arrêtez de m'importuner; ne me relancez plus; qu'on ne m'appelle plus; j'aimerais que mon numéro soit retiré; oubliez-moi; effacez-le (after "comment vous avez eu mon numéro?"); vous avez pas d'affaire à m'appeler
- **Threats:** je vais faire une plainte si vous continuez à m'appeler; la prochaine fois que vous appelez, j'appelle la police; je vais vous dénoncer au CRTC

*Fix:* allow "recevoir" and "autres" after "veux pas", "nationale" in the register's name, and the verbs communiquer, importuner and relancer. Do the first two groups now; the others can go to CAL-272.

**N3. Low, a choice to know about: many clear requests only mark this customer's lead.** `frenchOptOut.ts:54-100` and `:106-114`
Of the 104 everyday opt-outs, 35 did, for example "je vous prie de ne plus me contacter", "je ne veux plus recevoir d'appels de votre compagnie", "je vous demande d'effacer mon numéro" and "enlève-moi de ta liste, mon gars".
Any word of time in the same turn does it too: "Vous avez appelé lundi, enlevez-moi de votre liste". The person isn't called again for this customer, but the live call goes on, and another customer can still call.
It is the price of not blocking wrongly, and the right way round for now. *Fix, with CAL-272:* add "je vous prie de", "je vous demanderais de", "j'apprécierais" and "de votre compagnie" to the strict list, and look for a time only in the clause itself and the one after it.

**N4. Low: what is still wrongly clear.** `frenchOptOut.ts:71`, `:85-100`
Mostly one word that is an opt-out on its own: "Attendez, arrêtez, j'ai pas compris"; "Arrêtez, vous me faites rire"; "Lâchez-moi, je dois prendre l'autre ligne"; "Vous voulez quoi? Plus d'appels"; "Oui, plus d'appels"; "Combien d'appels? Pas d'appels".
Also "Pas besoin de me rappeler, je vais rester en ligne"; "Ne m'envoyez plus de messages, je préfère le téléphone"; "Enlevez mon nom et mettez le nom de la compagnie".
*Fix, with CAL-272:* let "arrêtez", "lâchez-moi" and "plus / pas d'appels" be clear only when they are the whole turn, apart from politeness, and never after "oui".

**N5. Low: how often ordinary talk marks a lead.** (*Run*, small numbers)
5 of 100 everyday sentences did: "on n'en a pas besoin pour l'instant" (N1), "est-ce que vous respectez la liste des numéros exclus?", "on a une base de données de clients qu'on n'appelle jamais", "on a arrêté d'appeler les clients pendant la pandémie" and "appelez-moi pas trop tôt, j'ouvre à dix heures".
A call has many sentences, so the share of *calls* will be higher. Nothing here measures that.
*Fix:* N1 first; then, in CAL-272, count how many real calls that weren't opt-outs marked the lead.

### Not checked
Real speech-to-text, real calls and a native speaker's judgement: that is what CAL-272 is for. Requests split over two turns are still missed, and are in CAL-272 as well.

### Summary of the second recheck
The dangerous mistake is gone: in 100 everyday sentences nobody was cut off or blocked for all customers, and 95 of 104 everyday opt-outs now have an effect. What remains costs a customer a lead, or is a gap that `main` has too.
Fix "pas besoin" and the few plain phrases in N2, then merge. Don't call Quebec before CAL-272 is done.

## After the second recheck (main session)

Not rechecked by the reviewer.

- **N1:** fixed. "Pas besoin de facture" no longer marks a lead, and a booked call stays booked.
- **N2:** the phrases to do now are recognised, and most of those that could wait.
- **N3, N4 and the rest of N5:** open, in CAL-272.

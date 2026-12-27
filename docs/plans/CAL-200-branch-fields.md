# CAL-200: a branch asks only about what is known

A branch took any text as its field, but a run holds only the email address and the contact's id: no trigger that can start a run passes data of its own. Every other field was always "false".

## Acceptance criteria
1. A branch can ask about the contact's business name, email address, or whether it has a tag. The page offers these three; the server refuses others, and an empty value, with a reason.
   The email address is the one the run writes to, even if the contact's was changed since.
2. Capitals and spaces around the text don't count.
3. The contact is the one of the run's own organisation, read when the branch is reached.
4. A branch saved before with another field goes on as it did: it compares with the run's data, which usually means "false". One that used `tag` or `businessName` now reads the contact, and criterion 2 applies to all.

Automation emails stay off.

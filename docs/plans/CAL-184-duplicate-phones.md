# CAL-184: the same person is added to an outreach sequence once

An entry with only a phone number, or only an address, could be saved again and again: the table's unique key doesn't compare empty fields. The claim on each step stops a second call or email to the same number or address, so the harm was a wrong list and count.

- New entries are compared with the sequence and with each other, by address and by the number itself, however it is written. Copies are skipped, and the page already says so ("already in this sequence").
- Two people at one number, each with an own address, are both kept, as before.
- Entries saved twice before this change stay. Nothing is live yet.
- Two requests at the same moment can still both save an entry. A lock or a new unique key (migration) would close that.

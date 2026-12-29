# CAL-281, first part: customers can add contacts and notes

## Problem
A deal needs a contact, and customers had no way to get one: the forms existed but were on no page. A note couldn't be added either.

## What changes
- **Contacts page:** "Add Contact". **A contact's page:** "Edit", "Delete" and a field for a note. "New Deal" links to the contacts page if the contact is missing.
- **`POST /api/contacts`:** a name and a phone number that can be read are required. The number is stored with its country code. A number that the customer already has, in any written form, is refused with an explanation, and so is an address that isn't an email address.
- **`PATCH` and `DELETE /api/contacts/:id`:** 404 for a contact that isn't the customer's (before: 200 and nothing done). A contact with deals can't be deleted; the page says why (before: an error without a reason). Its leads, notes and tasks stay, without the link, as the database already does.
- **History (CAL-268):** compares all written forms of a number. Leads are stored with ten digits, contacts mostly with +1.

## Left
- A qualified lead as a contact: second part of CAL-281.
- Changes of contacts aren't in the audit log (CAL-278).

No migration. Deploy crm-service (core) and the frontend together.

## Part 2: a qualified lead becomes a contact

Approved by Kavinda on 2026-12-29 (D-033).

- When a call's verdict makes a lead `QUALIFIED`, lead-service links it to the customer's contact with the same number, however the number is stored, or
  adds a contact with the lead's name, number and address (`services/lead-service/src/services/leadContact.ts`).
- An existing contact and an existing link aren't changed. Demo calls, leads without a readable number and organisations being deleted get none.
- No email, call or automation starts. A failure is logged without personal data, and the verdict stays.
- Someone who opts out at that moment isn't linked.
- Leads that qualified before this change stay as they are. A contact that the customer deleted comes back if its lead is called and qualifies again.
- The link also makes older code work for the same customer that never had a linked lead: a booking adds a deal, an email address heard in a call is stored
  if the contact has none, and a connected GoHighLevel account gets the call's summary if it knows the contact. Test that with a linked lead before CAL-199
  is deployed.

Not in here: `coldReplyWorker` stores a contact without a number as an empty text, and only one per customer can have that. It needs a migration
(`Contact.phone` optional).

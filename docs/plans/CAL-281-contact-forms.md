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

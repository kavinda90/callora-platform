/** How a person is shown. Someone who was removed from the team without a name has only a placeholder address left (CAL-259). */
export function personName(person: { name?: string | null; email?: string | null } | null | undefined): string {
  if (person?.name) return person.name;
  const email = person?.email ?? "";
  return /^removed\+.*@callora\.local$/.test(email) ? "Removed member" : email;
}

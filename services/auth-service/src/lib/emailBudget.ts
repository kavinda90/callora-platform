/**
 * CAL-145 — at most five password and verification emails an hour to one mailbox,
 * whoever asks for them and from wherever. The per-address limit in `edge` can't
 * see that several addresses mail the same person.
 *
 * In memory: production runs auth-service in one process. After a restart the
 * count starts again, which costs at most five more emails.
 */
const LIMIT = 5;
const WINDOW_MS = 60 * 60 * 1000;
/** Invitations to one mailbox in a day, from all organisations together (CAL-259). */
const INVITATIONS = 3;
const DAY_MS = 24 * WINDOW_MS;

const sent = new Map<string, { count: number; resetAt: number }>();

/** Several accounts can share a mailbox: `Jo@x.test`, `jo@x.test`, `jo+1@x.test`. */
function mailbox(email: string): string {
  const [, local, domain] = /^([^+]*).*@(.*)$/.exec(email.toLowerCase()) ?? [];
  return local === undefined ? email.toLowerCase() : `${local}@${domain}`;
}

/**
 * Takes one email from this address's allowance. False: send nothing.
 *
 * `accountId`: count for this account instead of its mailbox.
 */
export function takeEmailBudget(email: string, accountId?: string): boolean {
  return take(accountId ? `user:${accountId}` : mailbox(email), LIMIT, WINDOW_MS);
}

/** Of its own, so that invitations can't use up someone's password emails (CAL-259). */
export const takeInvitationBudget = (email: string): boolean => take(`invitation:${mailbox(email)}`, INVITATIONS, DAY_MS);

function take(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const entry = sent.get(key);
  if (entry && entry.resetAt > now) {
    if (entry.count >= limit) return false;
    entry.count++;
    return true;
  }
  for (const [id, { resetAt }] of sent) if (resetAt <= now) sent.delete(id);
  sent.set(key, { count: 1, resetAt: now + windowMs });
  return true;
}

/**
 * Takes a password reset from the account's own allowance, so that a stranger who
 * signs up and asks for verification emails can't use up the owner's resets. Not
 * for an unverified `+tag` address: anyone can make many of those for one mailbox.
 */
export function takeResetBudget(user: { id: string; email: string; emailVerified: boolean }): boolean {
  const own = user.emailVerified || !user.email.includes("+");
  return takeEmailBudget(user.email, own ? user.id : undefined);
}

export function resetEmailBudgets(): void {
  sent.clear();
}

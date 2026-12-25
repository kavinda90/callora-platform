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

const sent = new Map<string, { count: number; resetAt: number }>();

/** Several accounts can share a mailbox: `Jo@x.test`, `jo@x.test`, `jo+1@x.test`. */
function mailbox(email: string): string {
  const [, local, domain] = /^([^+]*).*@(.*)$/.exec(email.toLowerCase()) ?? [];
  return local === undefined ? email.toLowerCase() : `${local}@${domain}`;
}

/**
 * Takes one email from this address's allowance. False: send nothing.
 *
 * `verifiedUserId`: a confirmed account has its own allowance. Otherwise a
 * stranger could use up the mailbox's with sign-ups as `victim+1@`, and the
 * victim would get no password reset.
 */
export function takeEmailBudget(email: string, verifiedUserId?: string): boolean {
  const key = verifiedUserId ? `user:${verifiedUserId}` : mailbox(email);
  const now = Date.now();
  const entry = sent.get(key);
  if (entry && entry.resetAt > now) {
    if (entry.count >= LIMIT) return false;
    entry.count++;
    return true;
  }
  for (const [id, { resetAt }] of sent) if (resetAt <= now) sent.delete(id);
  sent.set(key, { count: 1, resetAt: now + WINDOW_MS });
  return true;
}

export function resetEmailBudgets(): void {
  sent.clear();
}

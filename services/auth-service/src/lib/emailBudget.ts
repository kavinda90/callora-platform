/**
 * CAL-145 — at most five password and verification emails an hour to one person,
 * whoever asks for them and from wherever. The per-address limit in `edge` can't
 * see that several addresses mail the same person.
 *
 * In memory: production runs auth-service in one process. After a restart the
 * count starts again, which costs at most five more emails.
 */
const LIMIT = 5;
const WINDOW_MS = 60 * 60 * 1000;

const sent = new Map<string, { count: number; resetAt: number }>();

/** Takes one email from this user's allowance. False: send nothing. */
export function takeEmailBudget(userId: string): boolean {
  const now = Date.now();
  const entry = sent.get(userId);
  if (entry && entry.resetAt > now) {
    if (entry.count >= LIMIT) return false;
    entry.count++;
    return true;
  }
  for (const [id, { resetAt }] of sent) if (resetAt <= now) sent.delete(id);
  sent.set(userId, { count: 1, resetAt: now + WINDOW_MS });
  return true;
}

export function resetEmailBudgets(): void {
  sent.clear();
}

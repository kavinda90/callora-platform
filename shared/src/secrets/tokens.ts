// The keys of customers' connected accounts (calendar, GoHighLevel), encrypted in the
// database (CAL-083). Rows from before that hold the plain key until it is saved again
// or the set-up command `encryptTokens` has run.

import { decryptSecret, encryptSecret } from "./crypto.js";

const SEALED = "enc:v1:";

export const isSealedToken = (stored: string): boolean => stored.startsWith(SEALED);

/** What to store for a key. */
export const sealToken = (token: string): string => SEALED + encryptSecret(token);

/** The key of a stored value. The error never holds any part of it. */
export function openToken(stored: string): string {
  if (!isSealedToken(stored)) return stored;
  try {
    return decryptSecret(stored.slice(SEALED.length));
  } catch {
    throw new Error("connection_key_unreadable");
  }
}

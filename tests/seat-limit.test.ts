/** CAL-259: how many people an organisation may have, open invitations included. */
import { expect, it, vi } from "vitest";

vi.mock("../shared/src/prisma/index.js", () => ({ prisma: {} }));
import { assertSeatAvailable, SeatLimitExceededError } from "../shared/src/quota/index.js";

const client = (seatLimit: number | null, users: number) => ({
  subscription: { findUnique: async () => ({ plan: { seatLimit } }) },
  user: { count: async () => users },
});

it.each([
  [3, 1, 1, true], [3, 2, 0, true], [3, 2, 1, false], [3, 3, 0, false], [3, 5, 0, false], [1, 1, 0, false], [null, 50, 9, true],
])("limit %s, %i people, %i invited: %s", async (limit, users, reserved, fits) => {
  const check = assertSeatAvailable("org", client(limit, users), reserved);
  if (fits) await expect(check).resolves.toBeUndefined();
  else await expect(check).rejects.toMatchObject({ name: SeatLimitExceededError.name, current: users + reserved, limit });
});

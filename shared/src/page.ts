/**
 * One page of a list, newest first (CAL-063). Rows saved in the same millisecond, as
 * an import does, are told apart by their id, so no page skips or repeats a row.
 */
type Args = Record<string, unknown>;

interface Model {
  findFirst(args: never): PromiseLike<unknown>;
  findMany(args: never): PromiseLike<unknown>;
}

export interface Page<T> {
  items: T[];
  /** Give it back as `cursor` for the next page. Null on the last one. */
  nextCursor: string | null;
}

/** A whole number from 1 to `max`, whatever the query says. */
export function pageLimit(value: unknown, fallback = 50, max = 200): number {
  return Math.min(Math.max(Math.trunc(Number(value)) || fallback, 1), max);
}

/** `cursor` and `limit` of a request's query. */
export function pageQuery(query: { cursor?: unknown; limit?: unknown }): { cursor: string | null; limit: number } {
  return { cursor: typeof query.cursor === "string" ? query.cursor : null, limit: pageLimit(query.limit) };
}

export async function readPage<T extends { id: string } = { id: string }>(
  model: Model,
  query: {
    /**
     * Whose rows these are; "everyone" only for operators. A cursor outside it gives an
     * empty page, whether it exists or not.
     */
    scope: Args | "everyone";
    /** What the caller chose to see. A cursor stays good when its row no longer matches. */
    filter?: Args;
    /** The date they are ordered by. */
    by?: string;
    cursor?: string | null;
    limit: number;
    /** Must include `id`. */
    select?: Args;
  },
): Promise<Page<T>> {
  const { filter = {}, by = "createdAt", cursor, limit, select } = query;
  const scope = query.scope === "everyone" ? {} : query.scope;
  // Prisma reads `undefined` as "any".
  const owners = Object.values(scope);
  if (query.scope !== "everyone" && (!owners.length || owners.some((v) => typeof v !== "string" || !v))) {
    throw new Error("readPage: incomplete scope");
  }

  let after: Args | null = null;
  if (cursor) {
    // Naming `deletedAt` turns off the filter of the shared client: the list goes on
    // after a row that has been deleted since.
    const at = (await model.findFirst({
      where: { ...scope, id: cursor, deletedAt: undefined },
      select: { [by]: true },
    } as never)) as Args | null;
    if (!at) return { items: [], nextCursor: null };
    after = { OR: [{ [by]: { lt: at[by] } }, { [by]: at[by], id: { lt: cursor } }] };
  }
  const rows = (await model.findMany({
    where: { ...filter, ...scope, ...(after && { AND: [after] }) },
    orderBy: [{ [by]: "desc" }, { id: "desc" }],
    take: limit + 1,
    ...(select && { select }),
  } as never)) as T[];
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items[limit - 1].id : null };
}

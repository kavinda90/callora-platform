/**
 * In-memory EmailSuppression delegate that copies the Prisma behaviours CAL-055
 * depends on (measured on real Postgres):
 *
 *  - a `where` value of `undefined` is no filter at all;
 *  - `findMany` with a `cursor` positions on the cursor row even when `where`
 *    excludes it; an id that exists nowhere gives [];
 *  - rows that compare equal under `orderBy` come back in no fixed order. The
 *    fake rotates them on every query, so paging without a unique tiebreaker
 *    drops or repeats rows.
 *
 * Anything it does not implement throws, so a changed query cannot pass quietly.
 */
export interface SuppressionRow {
  id: string;
  email: string;
  organizationId: string | null;
  reason: string;
  source: string | null;
  createdAt: Date;
}

type Field = keyof SuppressionRow;
type Where = { [K in Field]?: SuppressionRow[K] | { lt: string | Date } } & { OR?: Where[]; AND?: Where[] };
type OrderBy = { [K in Field]?: "asc" | "desc" };
type Select = { [K in Field]?: boolean };

interface FindManyArgs {
  where?: Where;
  orderBy?: OrderBy | OrderBy[];
  take?: number;
  skip?: number;
  cursor?: { id: string };
  select?: Select;
}

function matches(row: SuppressionRow, where: Where = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true;
    if (key === "OR") return (value as Where[]).some((w) => matches(row, w));
    if (key === "AND") return (value as Where[]).every((w) => matches(row, w));
    if (!(key in row)) throw new Error(`fake prisma: unsupported where key ${key}`);
    const have = row[key as Field];
    if (value instanceof Date) return have instanceof Date && +have === +value;
    if (value !== null && typeof value === "object") {
      if (Object.keys(value).join() === "lt") return have !== null && have < (value as { lt: string | Date }).lt;
      throw new Error(`fake prisma: unsupported filter on ${key}`);
    }
    return have === value;
  });
}

function compare(orderBy: OrderBy[]) {
  return (a: SuppressionRow, b: SuppressionRow): number => {
    for (const clause of orderBy) {
      for (const [field, dir] of Object.entries(clause)) {
        const x = a[field as Field] as string | Date;
        const y = b[field as Field] as string | Date;
        const diff = x < y ? -1 : x > y ? 1 : 0;
        if (diff !== 0) return dir === "desc" ? -diff : diff;
      }
    }
    return 0;
  };
}

function project(row: SuppressionRow, select?: Select): Partial<SuppressionRow> {
  if (!select) return { ...row };
  return Object.fromEntries(
    Object.entries(row).filter(([key]) => select[key as Field])
  ) as Partial<SuppressionRow>;
}

export function createSuppressionDb() {
  let rows: SuppressionRow[] = [];
  let queries = 0;

  /** Table scan in a different physical order each time. */
  const scan = (): SuppressionRow[] => {
    const n = rows.length ? queries++ % rows.length : 0;
    return [...rows.slice(n), ...rows.slice(0, n)];
  };

  return {
    reset(next: SuppressionRow[]) {
      rows = next.map((r) => ({ ...r }));
      queries = 0;
    },
    ids(): string[] {
      return rows.map((r) => r.id).sort();
    },
    delegate: {
      async findMany(args: FindManyArgs = {}) {
        const order = args.orderBy ? ([] as OrderBy[]).concat(args.orderBy) : [];
        const cmp = compare(order);
        let result = scan()
          .filter((r) => matches(r, args.where))
          .sort(cmp);
        if (args.cursor) {
          const at = rows.find((r) => r.id === args.cursor!.id);
          if (!at) return [];
          result = result.filter((r) => cmp(r, at) >= 0);
        }
        const start = args.skip ?? 0;
        const end = args.take === undefined ? undefined : start + args.take;
        return result.slice(start, end).map((r) => project(r, args.select));
      },
      async findFirst(args: { where?: Where; select?: Select } = {}) {
        const row = scan().find((r) => matches(r, args.where));
        return row ? project(row, args.select) : null;
      },
      async delete(args: { where: Where & { id: string } }) {
        const index = rows.findIndex((r) => matches(r, args.where));
        if (!args.where.id || index < 0) {
          throw Object.assign(new Error("fake prisma: record to delete does not exist"), { code: "P2025" });
        }
        return rows.splice(index, 1)[0];
      },
    },
  };
}

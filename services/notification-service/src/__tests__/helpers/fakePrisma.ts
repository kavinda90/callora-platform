/**
 * Small in-memory stand-in for the Prisma client, covering what the Resend
 * webhook paths use. It copies the Prisma behaviours these tests depend on:
 *   - `undefined` in a filter means "no filter"; `null` matches only NULL.
 *   - null is rejected inside a compound-unique `where`.
 *   - duplicate primary keys and updates of missing rows throw.
 *   - queries are lazy, and `$transaction([...])` is all-or-nothing.
 */
import { vi } from "vitest";

export type Row = Record<string, unknown>;

interface Args {
  where?: Row;
  data?: Row;
  create?: Row;
  update?: Row;
  orderBy?: Record<string, "asc" | "desc">;
  include?: Row;
}

const MODELS = [
  "resendWebhookEvent",
  "emailLog",
  "emailSuppression",
  "emailSend",
  "emailCampaign",
  "coldSend",
  "coldSequence",
  "coldRecipient",
  "coldReply",
  "coldEmailSender",
  "coldEmailDomain",
  "outreachRecipient",
  "outreachSequence",
] as const;

export type Model = (typeof MODELS)[number];

const METHODS = ["findUnique", "findFirst", "findMany", "create", "update", "updateMany", "upsert"] as const;
type Method = (typeof METHODS)[number];
const WRITES: readonly Method[] = ["create", "update", "updateMany", "upsert"];

const tables = new Map<Model, Row[]>();
let sequence = 0;

function table(model: Model): Row[] {
  let rows = tables.get(model);
  if (!rows) tables.set(model, (rows = []));
  return rows;
}

function isObject(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([field, condition]) => {
    if (condition === undefined) return true;
    if (field === "email_organizationId" && isObject(condition)) {
      if (typeof condition.organizationId !== "string" || typeof condition.email !== "string") {
        throw new Error("PrismaClientValidationError: compound unique fields must not be null");
      }
      return matches(row, condition);
    }
    if (isObject(condition) && Array.isArray(condition.in)) return condition.in.includes(row[field]);
    if (condition === null) return (row[field] ?? null) === null;
    return row[field] === condition;
  });
}

function apply(row: Row, data: Row = {}): void {
  for (const [field, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (isObject(value) && typeof value.increment === "number") {
      row[field] = Number(row[field] ?? 0) + value.increment;
    } else {
      row[field] = value;
    }
  }
}

function select(model: Model, args: Args): Row[] {
  const found = table(model).filter((r) => matches(r, args.where));
  const [order] = Object.entries(args.orderBy ?? {});
  if (order) {
    const [field, direction] = order;
    found.sort((a, b) => {
      const diff = Number(a[field] ?? 0) - Number(b[field] ?? 0);
      return direction === "desc" ? -diff : diff;
    });
  }
  return found;
}

function insert(model: Model, data: Row = {}): Row {
  const row: Row = { ...data, id: data.id ?? `${model}-${++sequence}` };
  if (table(model).some((r) => r.id === row.id)) {
    throw new Error(`PrismaClientKnownRequestError: unique constraint failed on ${model}.id`);
  }
  table(model).push(row);
  return { ...row };
}

function execute(model: Model, method: Method, args: Args): unknown {
  switch (method) {
    case "findUnique":
    case "findFirst": {
      const row = select(model, args)[0];
      return row ? { ...row } : null;
    }
    case "findMany":
      return select(model, args).map((r) => ({ ...r }));
    case "create":
      return insert(model, args.data);
    case "update": {
      const row = select(model, args)[0];
      if (!row) throw new Error(`PrismaClientKnownRequestError: ${model} record to update not found`);
      apply(row, args.data);
      return { ...row };
    }
    case "updateMany": {
      const rows = select(model, args);
      rows.forEach((r) => apply(r, args.data));
      return { count: rows.length };
    }
    case "upsert": {
      const row = select(model, args)[0];
      if (!row) return insert(model, args.create);
      apply(row, args.update);
      return { ...row };
    }
  }
}

/** Like a PrismaPromise: nothing runs until it is awaited. */
function lazy(run: () => unknown): PromiseLike<unknown> {
  let started: Promise<unknown> | undefined;
  return {
    then(onFulfilled, onRejected) {
      started ??= Promise.resolve().then(run);
      return started.then(onFulfilled, onRejected);
    },
  };
}

const makeMethod = () => vi.fn<(args: Args) => PromiseLike<unknown>>();
type Delegate = Record<Method, ReturnType<typeof makeMethod>>;

const delegates = Object.fromEntries(
  MODELS.map((model) => [model, Object.fromEntries(METHODS.map((m) => [m, makeMethod()])) as Delegate]),
) as Record<Model, Delegate>;

const $transaction = vi.fn<(operations: PromiseLike<unknown>[]) => Promise<unknown[]>>();

export const fakeDb = {
  client: { ...delegates, $transaction },

  /** Empty every table and restore the default behaviour of every method. */
  reset(): void {
    tables.clear();
    sequence = 0;
    for (const model of MODELS) {
      for (const method of METHODS) {
        const fn = delegates[model][method];
        fn.mockReset();
        fn.mockImplementation((args) => lazy(() => execute(model, method, args)));
      }
    }
    $transaction.mockReset();
    $transaction.mockImplementation(async (operations) => {
      const snapshot = new Map([...tables].map(([m, rows]) => [m, rows.map((r) => ({ ...r }))]));
      try {
        const results: unknown[] = [];
        for (const operation of operations) results.push(await operation);
        return results;
      } catch (err) {
        tables.clear();
        snapshot.forEach((rows, m) => tables.set(m, rows));
        throw err;
      }
    });
  },

  seed(model: Model, ...rows: Row[]): void {
    table(model).push(...rows.map((r) => ({ ...r })));
  },

  rows(model: Model): Row[] {
    return table(model).map((r) => ({ ...r }));
  },

  /** Make the next call of one method fail when it executes. */
  failOnce(model: Model, method: Method, message = "database unavailable"): void {
    delegates[model][method].mockImplementationOnce(() =>
      lazy(() => {
        throw new Error(message);
      }),
    );
  },

  /** Every write that was issued, as "model.method". */
  writes(): string[] {
    return MODELS.flatMap((model) =>
      WRITES.filter((m) => delegates[model][m].mock.calls.length > 0).map((m) => `${model}.${m}`),
    );
  },
};

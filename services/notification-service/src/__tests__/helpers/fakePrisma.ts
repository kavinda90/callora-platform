/**
 * Small in-memory stand-in for the Prisma client, covering what the Resend
 * webhook paths use. It copies the Prisma behaviours these tests depend on:
 *   - `undefined` in a filter means "no filter"; `null` matches only NULL.
 *   - an `OR` branch left with no conditions is dropped (it does not match all
 *     rows), and an `OR` with no branches left matches nothing. Checked against
 *     Prisma 5 on Postgres.
 *   - null is rejected inside a compound-unique `where`.
 *   - duplicate primary keys and updates of missing rows throw.
 *   - `emailSuppression` is unique on (email, organizationId): a second row for the
 *     same NON-NULL org throws `code: "P2002"`. Null orgs are distinct, as in Postgres.
 *   - queries are lazy, and `$transaction([...])` / `$transaction(async (tx) => ...)`
 *     are all-or-nothing (table snapshot restored on throw).
 *   - transactions are serialised by a mutex (models Postgres row locks).
 *   - `fakeDb.tx` is the handle given to interactive callbacks: separate vi.fn
 *     delegates over the same tables, so tests can tell tx writes from client writes.
 *   - `failOnce` fires inside execute(), so it works through client and tx alike.
 */
import { vi } from "vitest";

export type Row = Record<string, unknown>;

interface Args {
  where?: Row;
  data?: Row;
  skipDuplicates?: boolean;
  create?: Row;
  update?: Row;
  orderBy?: Record<string, "asc" | "desc">;
  include?: Row;
  select?: Row;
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
  "auditLog",
] as const;

export type Model = (typeof MODELS)[number];

const METHODS = ["findUnique", "findFirst", "findMany", "create", "createMany", "update", "updateMany", "upsert"] as const;
type Method = (typeof METHODS)[number];
const WRITES: readonly Method[] = ["create", "createMany", "update", "updateMany", "upsert"];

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
    if (field === "OR" && Array.isArray(condition)) {
      return (condition as Row[])
        .filter((branch) => Object.values(branch).some((value) => value !== undefined))
        .some((branch) => matches(row, branch));
    }
    if (field === "email_organizationId" && isObject(condition)) {
      if (typeof condition.organizationId !== "string" || typeof condition.email !== "string") {
        throw new Error("PrismaClientValidationError: compound unique fields must not be null");
      }
      return matches(row, condition);
    }
    if (isObject(condition) && Array.isArray(condition.in)) return condition.in.includes(row[field]);
    if (isObject(condition) && Array.isArray(condition.notIn)) return !condition.notIn.includes(row[field]);
    if (isObject(condition) && "not" in condition) {
      const not = condition.not;
      return not === null ? (row[field] ?? null) !== null : row[field] !== not;
    }
    if (isObject(condition) && condition.gte instanceof Date) {
      const value = row[field];
      if (!(value instanceof Date) || !(value >= condition.gte)) return false;
      return !(condition.lte instanceof Date) || value <= condition.lte;
    }
    if (isObject(condition) && condition.lt instanceof Date) {
      const value = row[field];
      return value instanceof Date && value < condition.lt;
    }
    if (condition === null) return (row[field] ?? null) === null;
    return row[field] === condition;
  });
}

function apply(row: Row, data: Row = {}): void {
  for (const [field, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (isObject(value) && typeof value.increment === "number") {
      row[field] = Number(row[field] ?? 0) + value.increment;
    } else if (isObject(value) && typeof value.decrement === "number") {
      row[field] = Number(row[field] ?? 0) - value.decrement;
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
  if (model === "resendWebhookEvent" || model === "coldReply") row.receivedAt ??= new Date();
  if (table(model).some((r) => r.id === row.id)) {
    throw new Error(`PrismaClientKnownRequestError: unique constraint failed on ${model}.id`);
  }
  if (
    model === "emailSuppression" &&
    typeof row.organizationId === "string" &&
    table(model).some((r) => r.email === row.email && r.organizationId === row.organizationId)
  ) {
    throw Object.assign(new Error("Unique constraint failed on (email, organizationId)"), { code: "P2002" });
  }
  table(model).push(row);
  return { ...row };
}

/** Pending failures keyed by "model.method"; consumed when a call executes. */
const failures = new Map<string, Array<string | Error>>();

function execute(model: Model, method: Method, args: Args): unknown {
  const pending = failures.get(`${model}.${method}`);
  if (pending?.length) {
    const failure = pending.shift();
    throw failure instanceof Error ? failure : new Error(failure);
  }
  switch (method) {
    case "findUnique":
    case "findFirst": {
      const row = select(model, args)[0];
      if (row && model === "coldEmailSender" && args.select?.domain) {
        return { ...row, domain: { ...table("coldEmailDomain").find((d) => d.id === row.domainId) } };
      }
      return row ? { ...row } : null;
    }
    case "findMany":
      return select(model, args).map((r) => ({ ...r }));
    case "create":
      return insert(model, args.data);
    case "createMany": {
      const given = args.data as unknown as Row[];
      const fresh = args.skipDuplicates ? given.filter((d) => !table(model).some((r) => r.id === d.id)) : given;
      fresh.forEach((d) => insert(model, d));
      return { count: fresh.length };
    }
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
function lazy(run: () => unknown): PromiseLike<unknown> & Pick<Promise<unknown>, "catch"> {
  let started: Promise<unknown> | undefined;
  const start = () => (started ??= Promise.resolve().then(run));
  return {
    then(onFulfilled, onRejected) {
      return start().then(onFulfilled, onRejected);
    },
    catch: ((onRejected) => start().catch(onRejected)) as Promise<unknown>["catch"],
  };
}

const makeMethod = () => vi.fn<(args: Args) => PromiseLike<unknown>>();
type Delegate = Record<Method, ReturnType<typeof makeMethod>>;

function makeDelegates(): Record<Model, Delegate> {
  return Object.fromEntries(
    MODELS.map((model) => [model, Object.fromEntries(METHODS.map((m) => [m, makeMethod()])) as Delegate]),
  ) as Record<Model, Delegate>;
}

const delegates = makeDelegates();
const txDelegates = makeDelegates();
const ALL_DELEGATES = [delegates, txDelegates];

type TxCallback = (tx: Record<Model, Delegate>) => Promise<unknown>;
const $transaction = vi.fn<(arg: PromiseLike<unknown>[] | TxCallback) => Promise<unknown>>();

/** Promise-chain mutex: one transaction at a time. */
let lock: Promise<unknown> = Promise.resolve();

export const fakeDb = {
  client: { ...delegates, $transaction },
  /** The handle passed to interactive `$transaction(async (tx) => ...)` callbacks. */
  tx: txDelegates,

  /** Empty every table and restore the default behaviour of every method. */
  reset(): void {
    tables.clear();
    failures.clear();
    sequence = 0;
    lock = Promise.resolve();
    for (const set of ALL_DELEGATES) {
      for (const model of MODELS) {
        for (const method of METHODS) {
          const fn = set[model][method];
          fn.mockReset();
          fn.mockImplementation((args) => lazy(() => execute(model, method, args)));
        }
      }
    }
    $transaction.mockReset();
    $transaction.mockImplementation((arg) => {
      const run = async (): Promise<unknown> => {
        const snapshot = new Map([...tables].map(([m, rows]) => [m, rows.map((r) => ({ ...r }))]));
        try {
          if (typeof arg === "function") return await arg(txDelegates);
          const results: unknown[] = [];
          for (const operation of arg) results.push(await operation);
          return results;
        } catch (err) {
          tables.clear();
          snapshot.forEach((rows, m) => tables.set(m, rows));
          throw err;
        }
      };
      const result = lock.then(run, run);
      lock = result.catch(() => undefined);
      return result;
    });
  },

  seed(model: Model, ...rows: Row[]): void {
    table(model).push(...rows.map((r) => ({ ...r })));
  },

  rows(model: Model): Row[] {
    return table(model).map((r) => ({ ...r }));
  },

  /** Make the next call of one method fail when it executes (client or tx). */
  failOnce(model: Model, method: Method, failure: string | Error = "database unavailable"): void {
    failures.set(`${model}.${method}`, [...(failures.get(`${model}.${method}`) ?? []), failure]);
  },

  /** Every write that was issued (through client or tx), as "model.method". */
  writes(): string[] {
    return MODELS.flatMap((model) =>
      WRITES.filter((m) => ALL_DELEGATES.some((d) => d[model][m].mock.calls.length > 0)).map(
        (m) => `${model}.${m}`,
      ),
    );
  },
};

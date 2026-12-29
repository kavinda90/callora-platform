/**
 * In-memory stand-in for the Prisma client, just big enough for auth-service routes.
 *
 * `where` clauses are actually evaluated (equality, null, { gt, lt, gte, lte, not, in }),
 * so a route that forgets a filter — e.g. `used: false` on reset tokens or
 * `organizationId` on a tenant query — returns the wrong row and the test fails.
 */
import { randomUUID } from "node:crypto";

type Row = Record<string, any>;
type Where = Record<string, any>;

function matchValue(actual: unknown, cond: unknown): boolean {
  if (cond === null) return actual === null || actual === undefined;
  if (cond instanceof Date) return actual instanceof Date && actual.getTime() === cond.getTime();
  if (typeof cond === "object" && !Array.isArray(cond)) {
    const c = cond as Record<string, any>;
    const a = actual as any;
    if ("gt" in c && !(a > c.gt)) return false;
    if ("gte" in c && !(a >= c.gte)) return false;
    if ("lt" in c && !(a < c.lt)) return false;
    if ("lte" in c && !(a <= c.lte)) return false;
    if ("not" in c && matchValue(actual, c.not)) return false;
    if ("in" in c && !c.in.includes(actual)) return false;
    if ("notIn" in c && c.notIn.includes(actual)) return false;
    if ("equals" in c && actual !== c.equals) return false;
    return true;
  }
  return actual === cond;
}

export function matches(row: Row, where: Where = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (cond === undefined) return true;
    if (k === "AND") return (cond as Where[]).every((w) => matches(row, w));
    if (k === "OR") return (cond as Where[]).some((w) => matches(row, w));
    return matchValue(row[k], cond);
  });
}

function applyData(row: Row, data: Row): Row {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === "object" && !(v instanceof Date) && "increment" in v) {
      row[k] = (row[k] ?? 0) + (v as any).increment;
    } else {
      row[k] = v;
    }
  }
  return row;
}

function pick(row: Row | undefined, select?: Record<string, any>): Row | null {
  if (!row) return null;
  if (!select) return { ...row };
  const out: Row = {};
  for (const k of Object.keys(select)) if (select[k]) out[k] = row[k];
  return out;
}

/** A to-one relation that `findUnique` can resolve from a nested `select`. */
interface Relation {
  table: () => Table;
  foreignKey: string;
  /** The key is on the other table: `organization.subscription`. */
  reverse?: boolean;
}

class Table {
  rows: Row[] = [];
  calls: { op: string; args: any }[] = [];
  constructor(
    private defaults: () => Row = () => ({}),
    private relations: Record<string, Relation> = {}
  ) {}

  private log(op: string, args: any) {
    this.calls.push({ op, args });
  }
  async create({ data }: { data: Row }) {
    this.log("create", { data });
    const row = { id: randomUUID(), createdAt: new Date(), ...this.defaults(), ...data };
    this.rows.push(row);
    return { ...row };
  }
  async findUnique({ where, select }: { where: Where; select?: Row }) {
    this.log("findUnique", { where, select });
    const row = this.rows.find((r) => matches(r, where));
    const out = pick(row, select);
    if (row && out && select) {
      for (const [name, rel] of Object.entries(this.relations)) {
        if (!select[name]) continue;
        const parent = rel.table().rows.find((p) => (rel.reverse ? p[rel.foreignKey] === row.id : p.id === row[rel.foreignKey]));
        out[name] = pick(parent, select[name].select);
      }
    }
    return out;
  }
  async findFirst({ where, select }: { where?: Where; select?: Row } = {}) {
    this.log("findFirst", { where, select });
    return pick(this.rows.find((r) => matches(r, where)), select);
  }
  async findMany({ where, select }: { where?: Where; select?: Row } = {}) {
    this.log("findMany", { where, select });
    return this.rows.filter((r) => matches(r, where)).map((r) => pick(r, select)!);
  }
  async update({ where, data }: { where: Where; data: Row }) {
    this.log("update", { where, data });
    const row = this.rows.find((r) => matches(r, where));
    if (!row) throw Object.assign(new Error(`update: record not found for ${JSON.stringify(where)}`), { code: "P2025" });
    return { ...applyData(row, data) };
  }
  async updateMany({ where, data }: { where: Where; data: Row }) {
    this.log("updateMany", { where, data });
    const hit = this.rows.filter((r) => matches(r, where));
    hit.forEach((r) => applyData(r, data));
    return { count: hit.length };
  }
  async deleteMany({ where }: { where?: Where } = {}) {
    this.log("deleteMany", { where });
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !matches(r, where));
    return { count: before - this.rows.length };
  }
  async count({ where }: { where?: Where } = {}) {
    return this.rows.filter((r) => matches(r, where)).length;
  }
}

export function createFakeDb() {
  const subscription = new Table();
  const organization = new Table(() => ({ status: "ACTIVE" }), {
    subscription: { table: () => subscription, foreignKey: "organizationId", reverse: true },
  });
  const tables = {
    user: new Table(() => ({ tokenVersion: 0, emailVerified: false, role: "MEMBER" }), {
      organization: { table: () => organization, foreignKey: "organizationId" },
    }),
    organization,
    dunningState: new Table(),
    creditLedger: new Table(),
    tenantProvisioning: new Table(),
    plan: new Table(),
    subscription,
    passwordResetToken: new Table(() => ({ used: false })),
    publicApiKey: new Table(() => ({ revokedAt: null, lastUsedAt: null })),
    auditLog: new Table(),
    teamInvitation: new Table(),
  };
  let queue: Promise<unknown> = Promise.resolve();
  const prisma: any = {
    ...tables,
    /** The lock, and the search for an address whatever its capitals (CAL-259); the real SQL runs in auth-isolation.check.mjs. */
    async $queryRaw(sql: TemplateStringsArray, ...values: any[]) {
      if (!sql.join("?").includes("lower(email) = ")) return [];
      const inOrg = sql.join("?").includes('"organizationId" = ') ? values[0] : null;
      return tables.user.rows.filter((u: Row) => u.email.toLowerCase() === values.at(-1) && (!inOrg || (u.organizationId === inOrg && !u.deletedAt)));
    },
    /** One after the other, as if each locked its rows; one that throws is taken back. */
    async $transaction(arg: any) {
      if (typeof arg !== "function") return Promise.all(arg);
      const run = queue.then(async () => {
        const before = Object.values(tables).map((t) => [t, t.rows.map((r) => ({ ...r }))] as const);
        try {
          return await arg(prisma);
        } catch (err) {
          for (const [t, rows] of before) t.rows = rows;
          throw err;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
  };
  function reset() {
    for (const t of Object.values(tables)) {
      t.rows = [];
      t.calls = [];
    }
  }
  return { prisma, tables, reset };
}

/** Single shared instance — the vi.mock factory and the tests import the same module. */
export const db = createFakeDb();

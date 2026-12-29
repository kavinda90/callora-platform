/**
 * CAL-070: a small in-memory stand-in for Prisma.
 *
 * Like Prisma it returns only what `select` names, so a check that forgets to
 * select `gdprDeletedAt` sees `undefined` and its test fails. `where` matches on
 * plain values and `in` / `not` / `lte`; other operators (`gt`, `OR`, ...) are
 * ignored, except `campaign: { name }` and `campaign: { name: { not } }`. `$queryRaw` answers the opt-out
 * lookups of compliance/optOut.ts, the way their SQL is meant to work, and the campaign
 * lock of services/callClaim.ts. Every write
 * is recorded, so "nothing was written" can be asserted.
 */

type Row = Record<string, any>;

export interface Write {
  model: string;
  op: string;
  args: any;
}

const WRITES = new Set(["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"]);

/** relation name -> [model, row => where] */
const RELATIONS: Record<string, [string, (row: Row) => Row]> = {
  organization: ["organization", (r) => ({ id: r.organizationId })],
  plan: ["plan", (r) => ({ id: r.planId })],
  lead: ["lead", (r) => ({ id: r.leadId })],
  contact: ["contact", (r) => ({ id: r.contactId })],
  campaign: ["campaign", (r) => ({ id: r.campaignId })],
};

function isPlain(v: unknown): boolean {
  return v === null || typeof v !== "object" || v instanceof Date;
}

export function createDb() {
  const rows: Record<string, Row[]> = {};
  const writes: Write[] = [];
  const reads: { model: string; op: string; args: any }[] = [];
  /** `"model.op"` -> error to throw, once per call while set. */
  const failures = new Map<string, Error>();
  let ids = 0;

  const table = (model: string) => (rows[model] ??= []);

  function flatten(where: Row = {}): [string, unknown][] {
    return Object.entries(where).flatMap(([k, v]): [string, unknown][] => {
      if (k === "OR" || k === "AND" || k === "NOT") return [];
      if (isPlain(v)) return [[k, v]];
      return k.includes("_") ? flatten(v as Row) : [];
    });
  }

  const operators = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (!v || typeof v !== "object" || v instanceof Date) return true;
      if ("in" in v) return (v as any).in.includes(row[k]);
      if ("lte" in v) return row[k] <= (v as any).lte;
      if (k !== "campaign" && "not" in v) return row[k] !== (v as any).not;
      return true;
    });

  const matches = (row: Row, where?: Row) =>
    operators(row, where) &&
    flatten(where).every(([k, v]) => v === undefined || row[k] === v || (v instanceof Date && k in row)) &&
    (typeof where?.campaign?.name !== "string" ||
      table("campaign").find((c) => c.id === row.campaignId)?.name === where.campaign.name) &&
    (where?.campaign?.name?.not === undefined ||
      table("campaign").find((c) => c.id === row.campaignId)?.name !== where.campaign.name.not);

  function shape(row: Row | undefined, args: any): Row | null {
    if (!row) return null;
    const { select, include } = args ?? {};
    const relation = (name: string, sub: any) => {
      const rel = RELATIONS[name];
      if (!rel) return undefined;
      const related = table(rel[0]).find((r) => matches(r, rel[1](row)));
      return shape(related, sub === true ? {} : sub);
    };
    if (select) {
      const out: Row = {};
      for (const [k, v] of Object.entries(select)) {
        if (!v) continue;
        out[k] = k in RELATIONS ? relation(k, v) : row[k];
      }
      return out;
    }
    const out = { ...row };
    for (const [k, v] of Object.entries(include ?? {})) if (v) out[k] = relation(k, v);
    return out;
  }

  function apply(row: Row, data: Row) {
    for (const [k, v] of Object.entries(data ?? {})) {
      if (v === undefined) continue;
      const step = v && typeof v === "object" ? ((v as any).increment ?? -(v as any).decrement) : NaN;
      row[k] = Number.isNaN(step) || step === undefined ? v : (row[k] ?? 0) + step;
    }
    return row;
  }

  function insert(model: string, data: Row): Row {
    const counters = model === "usageRecord"
      ? { callsMade: 0, leadsScraped: 0, placesScraped: 0, aiTokens: 0, emailsSent: 0, apiCallsThisMonth: 0, vapiSpendCents: 0 }
      : {};
    if (data.id && table(model).some((r) => r.id === data.id)) {
      throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    }
    const stamp = model === "lead" || model === "callLog" ? { createdAt: new Date() } : {};
    const row = apply({ id: `${model}-${++ids}`, ...counters, ...stamp }, data);
    table(model).push(row);
    return row;
  }

  function run(model: string, op: string, args: any): unknown {
    const failure = failures.get(`${model}.${op}`);
    if (failure) throw failure;
    if (WRITES.has(op)) writes.push({ model, op, args: structuredClone(args) });
    else reads.push({ model, op, args });
    const found = () => table(model).find((r) => matches(r, args?.where));
    switch (op) {
      case "findUnique":
      case "findFirst":
        return shape(found(), args);
      case "findMany":
        return table(model).filter((r) => matches(r, args?.where)).map((r) => shape(r, args));
      case "aggregate": {
        // Call minutes only (CAL-284); no row here has used any.
        if (model !== "callLog") throw new Error(`fake db: unsupported aggregate on ${model}`);
        return { _sum: { duration: null } };
      }
      case "count":
        return table(model).filter((r) => matches(r, args?.where)).length;
      case "create":
        return shape(insert(model, args.data), args);
      case "update": {
        const row = found();
        return shape(row ? apply(row, args.data) : insert(model, { ...args.where, ...args.data }), args);
      }
      case "createMany": {
        let count = 0;
        for (const d of args.data) {
          if (args.skipDuplicates && d.stepKey && table(model).some((r) => r.stepKey === d.stepKey)) continue;
          insert(model, d);
          count++;
        }
        return { count };
      }
      case "upsert": {
        const row = found();
        return shape(row ? apply(row, args.update) : insert(model, args.create), args);
      }
      case "updateMany": {
        const hit = table(model).filter((r) => matches(r, args?.where));
        hit.forEach((r) => apply(r, args.data));
        return { count: hit.length };
      }
      default:
        return { count: 0 };
    }
  }

  /** Run once, after the next "model.op". */
  const after = new Map<string, () => void>();
  const models: Record<string, any> = {};
  const prisma: any = new Proxy(
    {},
    {
      get(_t, name: string) {
        if (name === "then") return undefined;
        if (name === "$transaction") return async (fn: any) => (typeof fn === "function" ? fn(prisma) : Promise.all(fn));
        if (name === "$queryRaw") {
          return async (sql: TemplateStringsArray, org?: unknown, value?: unknown) => {
            const text = sql.join("?");
            if (text.includes("pg_try_advisory_xact_lock")) return [{ locked: true }]; // numberProvisioner.ts
            if (text.includes('FROM "Campaign"')) {
              return table("campaign").filter((r) => r.id === org && r.organizationId === value);
            }
            const hasDigits = (phone: unknown) =>
              String(phone ?? "").normalize("NFKC").replace(/\D/g, "").includes(String(value));
            if (text.includes('"doNotCall"')) {
              return table("lead").filter((r) => r.organizationId === org && r.doNotCall && hasDigits(r.phone));
            }
            if (text.includes('FROM "Blacklist"')) {
              return table("blacklist").filter(
                (r) => r.organizationId === org && !r.deletedAt && hasDigits(r.phoneNumber)
              );
            }
            return [];
          };
        }
        if (name === "$executeRaw") {
          return async (...args: unknown[]) => (writes.push({ model: "$raw", op: name, args }), 0);
        }
        return (models[name] ??= new Proxy(
          {},
          {
            get: (_m, op: string) => async (args: unknown) => {
              const result = await run(name, op, args);
              const hook = after.get(`${name}.${op}`);
              after.delete(`${name}.${op}`);
              hook?.();
              return result;
            },
          }
        ));
      },
    }
  );

  return {
    prisma,
    writes,
    reads,
    failures,
    after,
    table,
    seed(model: string, ...items: Row[]) {
      table(model).push(...items.map((i) => ({ ...i })));
    },
    row: (model: string, id: string) => table(model).find((r) => r.id === id)!,
    /** "model.op" of every write so far. */
    written: () => writes.map((w) => `${w.model}.${w.op}`),
    reset() {
      for (const k of Object.keys(rows)) delete rows[k];
      writes.length = 0;
      after.clear();
      reads.length = 0;
      failures.clear();
    },
  };
}

export type ClosedOrgDb = ReturnType<typeof createDb>;

export const MARKED_AT = new Date("2026-12-25T00:00:00.000Z");

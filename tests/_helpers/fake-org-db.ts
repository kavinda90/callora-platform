/**
 * CAL-070 — in-memory Prisma stand-in that HONOURS query filters, so a test fails
 * when a `gdprDeletedAt` filter or a loaded relation is removed. Covers equality,
 * null, in / notIn / not / gt(e) / lt(e), AND / OR / NOT, to-one and to-many
 * relation filters, compound unique keys, include / select, increment, startsWith.
 * A `$transaction` callback that throws, or a list with a failure, takes its own writes back; isolation
 * between transactions is not imitated.
 * An unknown operator throws instead of silently matching.
 */
export type Row = Record<string, any>;

type Rel = { model: string; many: boolean; local: string; foreign: string };
const one = (model: string, local: string): Rel => ({ model, many: false, local, foreign: "id" });
const back = (model: string, foreign: string, many = true): Rel => ({ model, many, local: "id", foreign });

const RELATIONS: Record<string, Record<string, Rel>> = {
  organization: { users: back("user", "organizationId"), campaigns: back("campaign", "organizationId"), contacts: back("contact", "organizationId"), usage: back("usageRecord", "organizationId"), leads: back("lead", "organizationId"), subscription: back("subscription", "organizationId", false), provisioning: back("tenantProvisioning", "organizationId", false) },
  user: { organization: one("organization", "organizationId") },
  subscription: { organization: one("organization", "organizationId"), plan: one("plan", "planId") },
  lead: {
    organization: one("organization", "organizationId"),
    campaign: one("campaign", "campaignId"),
    contact: one("contact", "contactId"),
    calls: back("callLog", "leadId"),
  },
  orgVapiNumber: { organization: one("organization", "organizationId") },
  callLog: { lead: one("lead", "leadId") },
  campaign: { organization: one("organization", "organizationId") },
  note: { lead: one("lead", "leadId") },
  task: { lead: one("lead", "leadId"), assignedTo: one("user", "assignedToId"), contact: one("contact", "contactId") },
  emailSend: { campaign: one("emailCampaign", "campaignId") },
  contact: { deals: back("deal", "contactId") },
  coldSequence: { steps: back("coldSequenceStep", "sequenceId") },
  coldSequenceStep: { sequence: one("coldSequence", "sequenceId") },
  outreachStep: { sequence: one("outreachSequence", "sequenceId") },
  coldRecipient: { sequence: one("coldSequence", "sequenceId") },
  outreachRecipient: { sequence: one("outreachSequence", "sequenceId") },
  outreachSequence: { steps: back("outreachStep", "sequenceId") },
  emailAutomationRun: {
    automation: one("emailAutomation", "automationId"),
    organization: one("organization", "organizationId"),
  },
  emailCampaign: {
    organization: one("organization", "organizationId"),
    recipientLists: back("emailCampaignList", "campaignId"),
  },
  emailCampaignList: { list: one("emailRecipientList", "listId") },
  emailRecipientListMember: { list: one("emailRecipientList", "listId") },
  webhookDelivery: { webhook: one("tenantWebhook", "webhookId") },
  coldEmailSender: { domain: one("coldEmailDomain", "domainId"), sends: back("coldSend", "senderId") },
  coldSend: { sender: one("coldEmailSender", "senderId") },
  coachingDigest: { insights: back("coachingInsight", "digestId") },
};

const UNIQUE: Record<string, string[]> = {
  contactAttempt: ["stepKey"],
  // The demo page chooses its lead's id (CAL-208).
  lead: ["id"],
  usageRecord: ["organizationId", "periodStart"],
  dncEntry: ["phoneE164"],
  // One ledger per organisation, and a top-up attempt's id is chosen (CAL-091).
  creditLedger: ["organizationId"],
  creditTransaction: ["id"],
};

const OPERATORS = ["equals", "in", "notIn", "not", "gt", "gte", "lt", "lte", "startsWith", "endsWith"];
const isPlain = (v: unknown): v is Row =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
const same = (a: unknown, b: unknown): boolean =>
  a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : (a ?? null) === (b ?? null);

export function createFakeDb() {
  const tables = new Map<string, Row[]>();
  const writes: string[] = [];
  const failures = new Map<string, Error[]>();
  const hooks = new Map<string, () => void>();
  let seq = 0;
  let raw: (sql: string, values: unknown[]) => unknown = () => [];

  const table = (model: string): Row[] => {
    let rows = tables.get(model);
    if (!rows) tables.set(model, (rows = []));
    return rows;
  };

  const related = (rel: Rel, row: Row): Row[] =>
    row[rel.local] == null ? [] : table(rel.model).filter((r) => r[rel.foreign] === row[rel.local]);

  function matches(model: string, row: Row, where: Row = {}): boolean {
    return Object.entries(where).every(([field, cond]) => {
      if (cond === undefined) return true;
      if (field === "AND") return ([] as Row[]).concat(cond).every((w) => matches(model, row, w));
      if (field === "OR") return (cond as Row[]).some((w) => matches(model, row, w));
      if (field === "NOT") return !([] as Row[]).concat(cond).some((w) => matches(model, row, w));
      const rel = RELATIONS[model]?.[field];
      if (rel) {
        const found = related(rel, row);
        if (rel.many) {
          if ("some" in cond) return found.some((r) => matches(rel.model, r, cond.some));
          if ("none" in cond) return !found.some((r) => matches(rel.model, r, cond.none));
          throw new Error(`fake db: unsupported relation filter ${model}.${field}`);
        }
        return found.length > 0 && matches(rel.model, found[0], cond.is ?? cond);
      }
      if (cond === null) return (row[field] ?? null) === null;
      if (!isPlain(cond)) return same(row[field], cond);
      const keys = Object.keys(cond);
      // Compound unique key, e.g. organizationId_periodStart.
      if (field.includes("_") && !keys.some((k) => OPERATORS.includes(k))) return matches(model, row, cond);
      return keys.every((op) => {
        const v = cond[op];
        const have = row[field] ?? null;
        if (v === undefined) return true;
        if (op === "equals") return same(have, v);
        if (op === "startsWith") return typeof have === "string" && have.startsWith(v as string);
        if (op === "endsWith") return typeof have === "string" && have.endsWith(v as string);
        if (op === "in") return (v as unknown[]).includes(have);
        if (op === "notIn") return !(v as unknown[]).includes(have);
        if (op === "not") return isPlain(v) ? !matches(model, row, { [field]: v }) : !same(have, v);
        if (op === "gt") return have !== null && have > (v as any);
        if (op === "gte") return have !== null && have >= (v as any);
        if (op === "lt") return have !== null && have < (v as any);
        if (op === "lte") return have !== null && have <= (v as any);
        throw new Error(`fake db: unsupported operator ${op} on ${model}.${field}`);
      });
    });
  }

  function ordered(rows: Row[], orderBy: Row | Row[] = []): Row[] {
    const keys = ([] as Row[]).concat(orderBy).flatMap((o) => Object.entries(o));
    const compare = (a: any, b: any) => (a > b ? 1 : a < b ? -1 : 0);
    return [...rows].sort((a, b) =>
      keys.reduce((found, [field, dir]) => found || compare(a[field], b[field]) * (dir === "desc" ? -1 : 1), 0),
    );
  }

  /** Apply include / select, returning only what Prisma would return. */
  function shape(model: string, row: Row, args: Row = {}): Row {
    const nested = (name: string, spec: any): unknown => {
      if (name === "_count") {
        return Object.fromEntries(Object.entries(spec.select).map(([k, v]) => [k, (nested(k, v) as Row[]).length]));
      }
      const rel = RELATIONS[model]?.[name];
      if (!rel) throw new Error(`fake db: unknown relation ${model}.${name}`);
      const opts: Row = spec === true ? {} : spec;
      let found = ordered(related(rel, row).filter((r) => matches(rel.model, r, opts.where)), opts.orderBy);
      if (opts.take != null) found = found.slice(0, opts.take);
      const shaped = found.map((r) => shape(rel.model, r, opts));
      return rel.many ? shaped : (shaped[0] ?? null);
    };
    if (args.select) {
      const out: Row = {};
      for (const [k, v] of Object.entries(args.select)) {
        if (!v) continue;
        out[k] = RELATIONS[model]?.[k] ? nested(k, v) : (row[k] ?? null);
      }
      return out;
    }
    const out: Row = { ...row };
    for (const [k, v] of Object.entries(args.include ?? {})) if (v) out[k] = nested(k, v);
    return out;
  }

  function apply(row: Row, data: Row = {}): void {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      if (isPlain(v) && typeof v.increment === "number") row[k] = (row[k] ?? 0) + v.increment;
      else if (isPlain(v) && typeof v.decrement === "number") row[k] = (row[k] ?? 0) - v.decrement;
      else row[k] = v;
    }
  }

  function insert(model: string, data: Row = {}): Row {
    const row: Row = { createdAt: new Date(), ...data, id: data.id ?? `${model}-new-${++seq}` };
    // As the schema defaults it: opt-outs are saved only where it is false.
    if (model === "lead") row.doNotCall ??= false;
    if (model === "creditLedger") {
      for (const f of ["balanceCents", "lifetimeAddedCents"]) row[f] ??= 0;
    }
    if (model === "usageRecord") {
      for (const f of ["callsMade", "placesScraped", "aiTokens", "emailsSent", "leadsScraped"]) row[f] ??= 0;
    }
    table(model).push(row);
    return row;
  }

  /** How to take back a transaction's writes, newest last. */
  type Undo = Array<() => void>;
  /** The same for each single request, in case it is one of a list. */
  const undoOf = new WeakMap<object, Undo>();

  function added(model: string, row: Row, undo?: Undo): Row {
    undo?.push(() => tables.set(model, table(model).filter((r) => r !== row)));
    return row;
  }

  function changed(row: Row, data: Row, undo?: Undo): void {
    const before = { ...row };
    apply(row, data);
    undo?.push(() => {
      for (const k of Object.keys(row)) delete row[k];
      Object.assign(row, before);
    });
  }

  function run(model: string, op: string, args: Row = {}, undo?: Undo): unknown {
    const pending = failures.get(`${model}.${op}`);
    if (pending?.length) throw pending.shift();
    const found = () => ordered(table(model).filter((r) => matches(model, r, args.where)), args.orderBy);
    if (/^(create|update|upsert|delete)/.test(op)) writes.push(`${model}.${op}`);
    switch (op) {
      case "findUnique":
      case "findFirst": {
        const row = found()[0];
        return row ? shape(model, row, args) : null;
      }
      case "findMany":
        return found()
          .slice(0, args.take ?? Infinity)
          .map((r) => shape(model, r, args));
      case "count":
        return found().length;
      case "aggregate": {
        // Sums only, and null for no rows, like Prisma.
        const extra = Object.keys(args).filter((k) => !["_sum", "where"].includes(k));
        if (!args._sum || extra.length) throw new Error(`fake db: unsupported aggregate on ${model}`);
        const rows = found();
        const sum = (f: string) => (rows.length ? rows.reduce((n, r) => n + (r[f] ?? 0), 0) : null);
        return { _sum: Object.fromEntries(Object.keys(args._sum).map((f) => [f, sum(f)])) };
      }
      case "groupBy": {
        // Distinct values of one field, without aggregates.
        const extra = Object.keys(args).filter((k) => !["by", "where"].includes(k));
        if (args.by?.length !== 1 || extra.length) throw new Error(`fake db: unsupported groupBy on ${model}`);
        const [field] = args.by;
        return [...new Set(found().map((r) => r[field]))].map((value) => ({ [field]: value }));
      }
      case "create":
        if (UNIQUE[model] && table(model).some((r) => UNIQUE[model].every((k) => same(r[k], args.data[k])))) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        return shape(model, added(model, insert(model, args.data), undo), args);
      case "createMany": {
        // `skipDuplicates` knows the primary key, which is what the claim on a
        // Stripe event relies on (CAL-026), and the unique keys below (CAL-081).
        let count = 0;
        for (const d of args.data) {
          const taken = (r: Row) =>
            (d.id !== undefined && r.id === d.id) ||
            (UNIQUE[model] !== undefined && UNIQUE[model].every((k) => same(r[k], d[k])));
          if (args.skipDuplicates && table(model).some(taken)) continue;
          added(model, insert(model, d), undo);
          count++;
        }
        return { count };
      }
      case "update": {
        const row = found()[0];
        if (!row) throw Object.assign(new Error(`fake db: ${model} to update not found`), { code: "P2025" });
        changed(row, args.data, undo);
        return shape(model, row, args);
      }
      case "updateMany": {
        // Like Prisma: without anything to change, nothing is counted.
        const rows = Object.values(args.data).some((v) => v !== undefined) ? found() : [];
        rows.forEach((r) => changed(r, args.data, undo));
        return { count: rows.length };
      }
      case "upsert": {
        const row = found()[0];
        if (!row) return shape(model, added(model, insert(model, args.create), undo), args);
        changed(row, args.update, undo);
        return shape(model, row, args);
      }
      case "delete":
      case "deleteMany": {
        const rows = found();
        if (op === "delete" && !rows.length) throw Object.assign(new Error("Record not found"), { code: "P2025" });
        tables.set(model, table(model).filter((r) => !rows.includes(r)));
        undo?.push(() => table(model).push(...rows));
        return op === "delete" ? { ...rows[0] } : { count: rows.length };
      }
      default:
        throw new Error(`fake db: unsupported operation ${model}.${op}`);
    }
  }

  const delegates = new Map<string, unknown>();
  const control = {
    writes,
    reset(): void {
      tables.clear();
      writes.length = 0;
      failures.clear();
      hooks.clear();
      seq = 0;
      raw = () => [];
    },
    seed(model: string, ...rows: Row[]): void {
      for (const r of rows) table(model).push({ ...r });
    },
    rows(model: string): Row[] {
      return table(model).map((r) => ({ ...r }));
    },
    row(model: string, id: string): Row | undefined {
      return control.rows(model).find((r) => r.id === id);
    },
    /** A copy of every table, to prove that nothing changed. */
    snapshot(): Record<string, Row[]> {
      return Object.fromEntries([...tables].filter(([, r]) => r.length).map(([m, r]) => [m, r.map((x) => ({ ...x }))]));
    },
    failOnce(model: string, op: string, error = new Error("database unavailable")): void {
      failures.set(`${model}.${op}`, [...(failures.get(`${model}.${op}`) ?? []), error]);
    },
    /** Run `fn` once, after the next `model.op` has read its rows. */
    after(model: string, op: string, fn: () => void): void {
      hooks.set(`${model}.${op}`, fn);
    },
    onRaw(fn: (sql: string, values: unknown[]) => unknown): void {
      raw = fn;
    },
    $transaction: async (arg: any): Promise<unknown> => {
      if (typeof arg !== "function") {
        // The list is running already: wait for all of it, then take back what was written.
        const results = await Promise.allSettled(arg as Promise<unknown>[]);
        const failed = results.find((r) => r.status === "rejected");
        if (!failed) return results.map((r) => (r as PromiseFulfilledResult<unknown>).value);
        for (const step of [...arg].reverse()) for (const back of (undoOf.get(step) ?? []).reverse()) back();
        throw failed.reason;
      }
      const undo: Undo = [];
      try {
        return await arg(clientFor(undo));
      } catch (err) {
        for (const back of undo.reverse()) back();
        throw err;
      }
    },
    $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => raw(sql.join("?"), values),
    $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => raw(sql.join("?"), values),
  };

  /** The database as seen outside a transaction, or inside the one `undo` belongs to. */
  function clientFor(undo?: Undo): any {
    const cache = undo ? new Map<string, unknown>() : delegates;
    return new Proxy(control, {
      get(target, prop: string) {
        if (prop in target) return (target as any)[prop];
        if (prop === "then") return undefined;
        let delegate = cache.get(prop);
        if (!delegate) {
          delegate = new Proxy(
            {},
            {
              get: (_t, op: string) => (args?: Row) => {
                const own: Undo = undo ?? [];
                const step = (async () => {
                  const result = run(prop, op, args, own);
                  const hook = hooks.get(`${prop}.${op}`);
                  if (hook) {
                    hooks.delete(`${prop}.${op}`);
                    hook();
                  }
                  return result;
                })();
                undoOf.set(step, own);
                return step;
              },
            },
          );
          cache.set(prop, delegate);
        }
        return delegate;
      },
    });
  }
  const client = clientFor();
  return client as typeof control;
}

export type FakeDb = ReturnType<typeof createFakeDb>;

/** One database per test file, shared by every mock factory of that file. */
export function fakeOrgDb(): FakeDb {
  const g = globalThis as { __cal070Db?: FakeDb };
  return (g.__cal070Db ??= createFakeDb());
}

"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createTenantDb = createTenantDb;
exports.call = call;
/**
 * CAL-103: a two-organisation in-memory stand-in for Prisma, plus an HTTP
 * helper. Service tests load it with `vi.importActual`.
 *
 * It copies what these tests depend on: `undefined` in a filter is no filter,
 * relation filters and filtered includes, the soft-delete filter on the models
 * the shared client covers (not on findUnique), and P2025 for a missing row.
 * A method it doesn't have throws.
 */
const express_1 = __importDefault(require("express"));
const one = (model, key) => ({ model, key });
const many = (model, key) => ({ model, key, many: true });
const RELATIONS = {
    coldSequence: { steps: many("coldSequenceStep", "sequenceId") },
    coldSequenceStep: { sequence: one("coldSequence", "sequenceId"), sends: many("coldSend", "stepId") },
    outreachSequence: { steps: many("outreachStep", "sequenceId") },
    outreachStep: { sequence: one("outreachSequence", "sequenceId") },
    coldEmailSender: { domain: one("coldEmailDomain", "domainId"), sends: many("coldSend", "senderId") },
    emailCampaign: { recipientLists: many("emailCampaignList", "campaignId") },
    emailCampaignList: { list: one("emailRecipientList", "listId") },
    emailRecipientListMember: { list: one("emailRecipientList", "listId") },
    contact: {
        leads: many("lead", "contactId"),
        deals: many("deal", "contactId"),
        tasks: many("task", "contactId"),
        notes: many("note", "contactId"),
    },
    deal: { contact: one("contact", "contactId"), assignedTo: one("user", "assignedToId") },
    task: { assignedTo: one("user", "assignedToId") },
    callLog: { lead: one("lead", "leadId") },
};
const SOFT_DELETE = new Set(["lead", "contact", "deal", "task", "note", "campaign", "callLog", "blacklist", "user"]);
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
function createTenantDb() {
    const tables = new Map();
    let sequence = 0;
    const table = (model) => {
        let rows = tables.get(model);
        if (!rows)
            tables.set(model, (rows = []));
        return rows;
    };
    const related = (relation, row) => relation.many
        ? table(relation.model).filter((r) => r[relation.key] === row.id)
        : table(relation.model).filter((r) => r.id === row[relation.key]);
    function matches(model, row, where = {}) {
        return Object.entries(where).every(([field, condition]) => {
            if (condition === undefined)
                return true;
            if (field === "OR")
                return condition.some((w) => matches(model, row, w));
            const relation = RELATIONS[model]?.[field];
            if (relation) {
                const none = isObject(condition) && "none" in condition;
                const wanted = (none ? condition.none : condition);
                return related(relation, row).some((r) => matches(relation.model, r, wanted)) !== none;
            }
            if (isObject(condition)) {
                if (Array.isArray(condition.in))
                    return condition.in.includes(row[field]);
                if (Array.isArray(condition.notIn))
                    return !condition.notIn.includes(row[field]);
                const value = row[field];
                if ("gte" in condition)
                    return value >= condition.gte;
                if ("gt" in condition)
                    return value > condition.gt;
                if ("not" in condition)
                    return (row[field] ?? null) !== condition.not;
                throw new Error(`fake prisma: unsupported filter on ${model}.${field}`);
            }
            return (row[field] ?? null) === condition;
        });
    }
    function select(model, args, softDelete) {
        const where = (args.where ?? {});
        const hidden = softDelete && SOFT_DELETE.has(model) && !("deletedAt" in where);
        return table(model).filter((r) => matches(model, r, where) && !(hidden && r.deletedAt));
    }
    function project(model, row, args) {
        const out = { ...row };
        const wanted = { ...args.select, ...args.include };
        for (const [name, spec] of Object.entries(wanted)) {
            const relation = RELATIONS[model]?.[name];
            if (!relation || !spec)
                continue;
            const nested = isObject(spec) ? spec : {};
            const rows = related(relation, row)
                .filter((r) => matches(relation.model, r, (nested.where ?? {})))
                .map((r) => project(relation.model, r, nested));
            out[name] = relation.many ? rows : (rows[0] ?? null);
        }
        return out;
    }
    function write(model, row, data) {
        for (const [field, value] of Object.entries(data)) {
            if (value === undefined)
                continue;
            const relation = RELATIONS[model]?.[field];
            if (relation && isObject(value)) {
                if (value.deleteMany) {
                    const gone = new Set(related(relation, row));
                    tables.set(relation.model, table(relation.model).filter((r) => !gone.has(r)));
                }
                for (const child of (value.create ?? [])) {
                    insert(relation.model, { ...child, [relation.key]: row.id });
                }
            }
            else if (isObject(value) && typeof value.increment === "number") {
                row[field] = Number(row[field] ?? 0) + value.increment;
            }
            else if (isObject(value) && "set" in value) {
                row[field] = value.set;
            }
            else {
                row[field] = value;
            }
        }
    }
    function insert(model, data) {
        const row = { id: data.id ?? `${model}-new-${++sequence}` };
        table(model).push(row);
        write(model, row, data);
        return row;
    }
    function existing(model, args) {
        const row = select(model, args, false)[0];
        if (!row)
            throw Object.assign(new Error(`${model} not found`), { code: "P2025" });
        return row;
    }
    const remove = (model, rows) => tables.set(model, table(model).filter((r) => !rows.includes(r)));
    const methods = {
        findUnique: (m, a) => {
            const row = select(m, a, false)[0];
            return row ? project(m, row, a) : null;
        },
        findFirst: (m, a) => {
            const row = select(m, a, true)[0];
            return row ? project(m, row, a) : null;
        },
        findMany: (m, a) => select(m, a, true).map((r) => project(m, r, a)),
        count: (m, a) => select(m, a, true).length,
        groupBy: (m, a) => {
            const by = a.by[0];
            return [...new Set(select(m, a, true).map((r) => r[by]))].map((value) => ({ [by]: value }));
        },
        create: (m, a) => project(m, insert(m, a.data), a),
        update: (m, a) => {
            const row = existing(m, a);
            write(m, row, a.data);
            return project(m, row, a);
        },
        updateMany: (m, a) => {
            // Like Prisma: without anything to change, nothing is counted.
            const rows = Object.values(a.data).some((v) => v !== undefined) ? select(m, a, false) : [];
            rows.forEach((r) => write(m, r, a.data));
            return { count: rows.length };
        },
        delete: (m, a) => {
            const row = existing(m, a);
            remove(m, [row]);
            return row;
        },
        createMany: (m, a) => {
            const rows = a.data;
            for (const row of rows)
                insert(m, row);
            return { count: rows.length };
        },
        deleteMany: (m, a) => {
            const rows = select(m, a, false);
            remove(m, rows);
            return { count: rows.length };
        },
    };
    const prisma = new Proxy({}, {
        get: (_t, model) => 
        // No rollback and no isolation; a raw query is only ever a row lock.
        model === "$transaction" ? (run) => run(prisma)
            : model === "$queryRaw" ? async () => []
                : new Proxy({}, {
                    get: (_m, method) => async (args = {}) => {
                        const run = methods[method];
                        if (!run)
                            throw new Error(`fake prisma: unsupported ${model}.${method}`);
                        return run(model, args);
                    },
                }),
    });
    return {
        prisma,
        reset: () => tables.clear(),
        seed(model, ...rows) {
            table(model).push(...rows.map((r) => ({ ...r })));
        },
        rows: (model) => table(model).map((r) => ({ ...r })),
        row: (model, id) => {
            const found = table(model).find((r) => r.id === id);
            return found && { ...found };
        },
    };
}
/** One request against a router mounted on an app of its own. */
async function call(router, method, path, body) {
    const app = (0, express_1.default)();
    app.use(express_1.default.json());
    app.use(router);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", () => r()));
    try {
        const { port } = server.address();
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
            method,
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
    }
    finally {
        server.close();
    }
}

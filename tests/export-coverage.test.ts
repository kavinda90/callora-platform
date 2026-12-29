/**
 * CAL-121 — the customer's data export holds every kind of data we keep about
 * them, or this file says why not. And no column that looks like a secret or
 * like what Callora pays gets into it.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const read = (file: string): string => readFileSync(path.join(__dirname, "..", file), "utf8");

interface Model {
  name: string;
  fields: { name: string; type: string }[];
}
const models: Model[] = [...read("shared/src/prisma/schema.prisma").matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)].map((m) => ({
  name: m[1],
  fields: [...m[2].matchAll(/^\s+(\w+)\s+(\w+)/gm)].map((f) => ({ name: f[1], type: f[2] })),
}));

const source = read("services/crm-service/src/services/orgExport.ts");
const route = read("services/crm-service/src/routes/privacy.ts");
const client = (name: string): string => name[0].toLowerCase() + name.slice(1);
const isExported = (name: string): boolean =>
  new RegExp(`(prisma\\.${client(name)}\\.find|model: "${client(name)}")`).test(source + route);

const NOT_EXPORTED: Record<string, string> = {
  PasswordResetToken: "a secret, valid for an hour",
  AuditLog: "also names our operators; the customer's own part is on the audit log page",
  EmailCampaignList: "inside emailCampaigns, as recipientLists",
  CallEmbedding: "pieces of the transcripts, which are exported whole",
  TenantProvisioning: "progress of our own set-up",
  TenantConcurrency: "our own technical limits",
  TenantMarginSnapshot: "what Callora earns and pays",
  CampaignCostRollup: "what Callora pays",
  CohortFunnelSnapshot: "weekly counts made from the exported leads and calls",
  NumberReputationCheck: "a vendor's report about a number that is ours",
  ColdEmailDomainReputation: "a vendor's report",
};

/** With `organizationId`, or belonging to a model that has it. */
function tenantModels(): string[] {
  const found = new Set(models.filter((m) => m.fields.some((f) => f.name === "organizationId")).map((m) => m.name));
  for (let before = -1; before !== found.size; ) {
    before = found.size;
    for (const m of models) {
      const parent = m.fields.some((f) => found.has(f.type) && m.fields.some((id) => id.name === `${f.name}Id`));
      if (parent) found.add(m.name);
    }
  }
  return [...found];
}

describe("the data export", () => {
  it("holds every kind of customer data, or says here why not", () => {
    const tenant = tenantModels();
    expect(tenant.length).toBeGreaterThan(60);
    expect(tenant.filter((name) => !isExported(name) && !(name in NOT_EXPORTED))).toEqual([]);
    expect(Object.keys(NOT_EXPORTED).filter((name) => isExported(name) || !tenant.includes(name))).toEqual([]);
  });

  it("has no column that looks like a secret or a cost of ours", () => {
    const suspicious = /token|secret|hash|password|recovery|costcents|spendcents|errorMessage|syncError/i;
    /** Looked at, and fine to hand to the customer. */
    const FINE = ["DNCEntry.phoneHash", "CalendarConnection.tokenExpiresAt", "GhlConnection.tokenExpiresAt", "CreditLedger.lifetimeSpentCents"];
    const constants: Record<string, string[]> = { COST: ["monthlyCostCents"], ERROR: ["errorMessage"], "...LOGIN_FIELDS": ["accessToken", "refreshToken"] };
    const leaks: string[] = [];
    let seen = 0;
    for (const [, name, rest] of source.matchAll(/^  \w+: \{ model: "(\w+)"(.*)\},$/gm)) {
      const list = /hide: \[(.*?)\]/.exec(rest)?.[1] ?? "";
      const hidden = list.split(",").flatMap((x) => constants[x.trim()] ?? [x.trim().replace(/"/g, "")]);
      const model = models.find((m) => client(m.name) === name);
      if (!model) throw new Error(`no model for ${name}`);
      seen++;
      for (const f of model.fields) {
        const id = `${model.name}.${f.name}`;
        if (suspicious.test(f.name) && !hidden.includes(f.name) && !FINE.includes(id)) leaks.push(id);
      }
    }
    expect(leaks).toEqual([]);
    expect(seen).toBe(source.match(/\{ model: "/g)?.length);
  });
});

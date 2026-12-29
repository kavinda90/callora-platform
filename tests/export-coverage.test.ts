/**
 * CAL-121 — the customer's data export holds every kind of data we keep about
 * them, or this file says why not. Every column in it is on a list, so that a
 * new secret, or what Callora pays, doesn't get into it unnoticed.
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

/** Nothing of a customer's. */
const NOT_THEIRS = [
  "PlatformUser", "Plan", "PlatformSecret", "KeyAccessLog", "CallWindowConfig", "StripeWebhookEvent", "ResendWebhookEvent",
  "ColdEmailVerification", "CampaignTemplate", "DncEntry", "NumberPurchase",
];
/** Read with a list of allowed columns, so a new one isn't exported by itself. */
const WITH_SELECT = ["User", "TeamInvitation", "CallLog", "UsageRecord"];

const modelNames = new Set(models.map((m) => m.name));

/** What a customer gets: every column of the exported models, without the hidden ones. */
function exportedColumns(): Record<string, string[]> {
  const constants: Record<string, string[]> = {
    COST: ["monthlyCostCents"],
    ERROR: ["errorMessage"],
    "...LOGIN_FIELDS": ["accessToken", "refreshToken"],
  };
  const hidden: Record<string, string[]> = { organization: ["zapierTriggerToken"] };
  for (const [, name, rest] of source.matchAll(/\{ model: "(\w+)"(.*)\},$/gm)) {
    const list = /hide: \[(.*?)\]/.exec(rest)?.[1] ?? "";
    hidden[name] = list.split(",").flatMap((x) => constants[x.trim()] ?? [x.trim().replace(/"/g, "")]);
  }
  const columns: Record<string, string[]> = {};
  for (const m of models.filter((x) => isExported(x.name) && !(x.name in NOT_EXPORTED) && !WITH_SELECT.includes(x.name))) {
    columns[m.name] = m.fields
      .filter((f) => !modelNames.has(f.type) && !hidden[client(m.name)]?.includes(f.name))
      .map((f) => f.name);
  }
  return columns;
}

describe("the data export", () => {
  it("accounts for every table: exported, or with a reason why not", () => {
    const excused = [...Object.keys(NOT_EXPORTED), ...NOT_THEIRS];
    expect(models.length).toBeGreaterThan(75);
    // A new table: export it in orgExport.ts, or give the reason above.
    expect(models.map((m) => m.name).filter((name) => !isExported(name) && !excused.includes(name))).toEqual([]);
    expect(excused.filter((name) => !modelNames.has(name))).toEqual([]);
  });

  it("holds only the columns that were looked at", async () => {
    // A new column: may the customer's admin see it? If not, hide it in orgExport.ts. Then run this test with `-u`.
    const lines = Object.entries(exportedColumns()).map(([model, columns]) => `${model}: ${columns.join(", ")}\n`);
    await expect(lines.join("")).toMatchFileSnapshot("fixtures/export-columns.txt");
  });

  it("adds no whole related rows", () => {
    expect(source.match(/include: \{.*?\}/g)).toEqual(["include: { recipientLists: { select: { listId: true }"]);
  });
});

/**
 * Number provisioner.
 *
 * Numbers are bought in Callora's Twilio account and imported into Vapi (CAL-228).
 * Buying is off: see lib/numberPurchases.ts.
 *
 * Owns the lifecycle of OrgVapiNumber rows:
 *   - provisionDedicated(orgId) — buy a number when an org becomes paid
 *   - releaseNumber(orgId)      — release on cancel / long PAST_DUE
 *   - rotatePoolNumber(id)      — release + replace a pool number weekly
 *
 * Each runs under a database lock for its organisation, so that two events of one
 * checkout never buy two numbers. Twilio holds our name for each number: after a
 * crash the next try finds what was bought and goes on from there (CAL-118).
 *
 * SCHEMA NOTE
 * -----------
 * `OrgVapiNumber.organizationId` is currently `String @unique` (non-null).
 * Pool numbers therefore need a "tenant" to attach to. To stay schema-safe
 * without a migration, we lazily create a single sentinel Organization row
 * (`POOL_ORG_ID`) and hang every POOL row off it via a synthetic
 * `vapiPhoneNumberId`-shaped key. This keeps the column non-null while
 * letting many POOL numbers coexist (the @unique applies to organizationId,
 * so we cannot have multiple rows with the *same* org — which means in
 * practice, pool rows live on distinct sentinel orgs OR we relax the unique
 * via a follow-up migration. Until that migration, we model the pool as
 * separate sentinel orgs prefixed with `POOL_ORG_PREFIX` so each pool
 * number gets its own row legally.
 *
 * Recommended follow-up: change `organizationId String @unique` to
 *   `organizationId String? @unique` and drop the sentinel rows. See
 *   the report for details.
 */

import { callCountry, isOrgBlocked, logger, prisma } from "@callora/shared";
import { UnrecoverableError } from "bullmq";
import { NUMBER_PURCHASES_ENABLED } from "../lib/numberPurchases.js";
import { assertVapiReady, findNumber, importNumber, releaseNumber as vapiReleaseNumber, type VapiNumber } from "./vapiClient.js";
import { buyNumber, findNumbers, giveNumberBack, twilioKeys, type TwilioKeys } from "./twilioClient.js";

const DEFAULT_AREA_CODE = process.env.DEFAULT_AREA_CODE ?? "415";
const DEFAULT_NUMBER_COST_CENTS = Number(
  process.env.VAPI_NUMBER_MONTHLY_CENTS ?? "115" // Twilio, December 2026
);

export type NumberProvisioningMode = "vapi-managed" | "byo" | "pool";

export function getProvisioningMode(): NumberProvisioningMode {
  const raw = (process.env.NUMBER_PROVISIONING_MODE ?? "vapi-managed").toLowerCase();
  if (raw === "byo" || raw === "pool" || raw === "vapi-managed") {
    return raw as NumberProvisioningMode;
  }
  return "vapi-managed";
}

const POOL_ORG_PREFIX = "pool::";
const POOL_ROTATE_THRESHOLD_DAYS = 7;
const POOL_SPAM_SCORE_THRESHOLD = Number(process.env.POOL_SPAM_THRESHOLD ?? "0.6");

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

async function ensurePoolSentinelOrg(suffix: string): Promise<string> {
  const id = `${POOL_ORG_PREFIX}${suffix}`;
  await prisma.organization.upsert({
    where: { id },
    update: {},
    create: {
      id,
      name: `__pool_sentinel_${suffix}`,
      status: "SUSPENDED", // never accept tenant traffic
    },
  });
  return id;
}

/** Buying is switched off. A job isn't tried again. */
export class NumberPurchasesOffError extends UnrecoverableError {
  constructor() {
    super("Phone numbers can't be bought yet");
    this.name = "NumberPurchasesOffError";
  }
}

/** Someone else is buying or releasing this number right now: try again later. */
export class NumberBusyError extends Error {
  constructor() {
    super("This number is being bought or released");
    this.name = "NumberBusyError";
  }
}

/**
 * One at a time for `key`. The lock ends with its transaction, also when the process
 * dies; what `run` writes is saved on its own. Longer than all vendor time limits together.
 */
function oneAtATime<T>(key: string, run: () => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx: Pick<typeof prisma, "$queryRaw">) => {
      const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext(${`number:${key}`})) AS locked`;
      if (!row?.locked) throw new NumberBusyError();
      return run();
    },
    { timeout: 180_000, maxWait: 10_000 }
  );
}

/** Our name for a number at Twilio, which allows 64 characters. */
const numberName = (key: string) => `callora:${key}`.slice(0, 64);

const countryOf = (areaCode: string) => {
  const country = /^[2-9](?!11)\d{2}$/.test(areaCode) ? callCountry(`+1${areaCode}5550100`) : null;
  return country === "US" || country === "CA" ? country : null;
};

/** The number called `key`: found if an earlier try bought it, otherwise bought. */
async function acquireNumber(key: string, wantedAreaCode: string): Promise<VapiNumber & { areaCode: string }> {
  if (!NUMBER_PURCHASES_ENABLED) throw new NumberPurchasesOffError();
  const twilio = await twilioKeys();
  if (!twilio) throw new Error("No Twilio account is set");
  // Before the purchase: a number that Vapi can't use still costs money.
  await assertVapiReady();
  const name = numberName(key);
  const areaCode = countryOf(wantedAreaCode) ? wantedAreaCode : DEFAULT_AREA_CODE;
  const country = countryOf(areaCode) ?? "US";
  const [owned] = await findNumbers(twilio, { name });
  const { e164 } = owned ?? (await buyNumber(twilio, { name, country, areaCode }));
  const imported = (await findNumber(e164)) ?? (await importNumber({ e164, name, twilio }));
  return { ...imported, areaCode: e164.slice(2, 5) };
}

/** Takes every number called `key` out of Vapi and gives it back to Twilio. */
async function giveBackByName(twilio: TwilioKeys, key: string): Promise<void> {
  for (const owned of await findNumbers(twilio, { name: numberName(key) })) {
    const imported = await findNumber(owned.e164);
    if (imported) await vapiReleaseNumber(imported.id);
    await giveNumberBack(twilio, owned.sid);
  }
}

async function pickAreaCodeForOrg(orgId: string): Promise<string> {
  // Best-effort: pick the most common area-code prefix among the org's
  // recent leads. Falls back to DEFAULT_AREA_CODE.
  try {
    const leads = await prisma.lead.findMany({
      where: { organizationId: orgId, phone: { not: null } },
      select: { phone: true },
      take: 200,
      orderBy: { createdAt: "desc" },
    });
    const counts = new Map<string, number>();
    for (const l of leads) {
      const digits = (l.phone ?? "").replace(/[^0-9]/g, "");
      // Only US and Canadian numbers have one.
      const code = digits.length === 11 && digits[0] === "1" ? digits.slice(1, 4) : digits.length === 10 ? digits.slice(0, 3) : "";
      if (countryOf(code)) counts.set(code, (counts.get(code) ?? 0) + 1);
    }
    let best: string | null = null;
    let bestN = 0;
    for (const [k, v] of counts) {
      if (v > bestN) {
        best = k;
        bestN = v;
      }
    }
    return best ?? DEFAULT_AREA_CODE;
  } catch {
    return DEFAULT_AREA_CODE;
  }
}

/* ------------------------------------------------------------------ */
/* Public API                                                         */
/* ------------------------------------------------------------------ */

/**
 * Buy and assign a dedicated number for `orgId`. Idempotent:
 *   - an ACTIVE OrgVapiNumber → that one
 *   - one that an earlier try bought → goes on with it
 *   - none, or a RELEASED one → buys a new one
 */
export async function provisionDedicated(
  orgId: string,
  areaCodeOverride?: string
): Promise<{
  vapiPhoneNumberId: string;
  e164: string;
  alreadyProvisioned: boolean;
}> {
  const active = async () => {
    const row = await prisma.orgVapiNumber.findUnique({ where: { organizationId: orgId } });
    if (row?.status !== "ACTIVE") return null;
    return { vapiPhoneNumberId: row.vapiPhoneNumberId, e164: row.e164, alreadyProvisioned: true };
  };
  const existing = await active();
  if (existing) return existing;
  if (!NUMBER_PURCHASES_ENABLED) throw new NumberPurchasesOffError();
  if (getProvisioningMode() === "byo") {
    throw new Error(`BYO number not configured for org ${orgId}`);
  }

  return oneAtATime(orgId, async () => {
    const meanwhile = await active();
    if (meanwhile) return meanwhile;

    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { gdprDeletedAt: true },
    });
    if (!org) throw new Error(`org ${orgId} not found`);
    if (org.gdprDeletedAt) throw new Error(`org ${orgId} is closed`); // CAL-070
    // Unrecoverable, so the queue doesn't retry into a later payment (CAL-124).
    if (await isOrgBlocked(orgId)) throw new UnrecoverableError(`org ${orgId} is blocked`);

    // The signup's area code, or the most common one among recent leads, or the default.
    const bought = await acquireNumber(orgId, areaCodeOverride ?? (await pickAreaCodeForOrg(orgId)));
    const data = {
      vapiPhoneNumberId: bought.id,
      e164: bought.number,
      provider: "twilio",
      status: "ACTIVE" as const,
      monthlyCostCents: DEFAULT_NUMBER_COST_CENTS,
      provisionedAt: new Date(),
      areaCode: bought.areaCode,
    };
    // Together: calls also read the organisation's own columns.
    await prisma.$transaction(async (tx: Pick<typeof prisma, "orgVapiNumber" | "organization" | "auditLog">) => {
      await tx.orgVapiNumber.upsert({
        where: { organizationId: orgId },
        create: { organizationId: orgId, ...data },
        update: { ...data, releasedAt: null },
      });
      await tx.organization.update({
        where: { id: orgId },
        data: { vapiPhoneNumberId: bought.id, vapiPhoneNumber: bought.number },
      });
      await tx.auditLog.create({
        data: { actorType: "SYSTEM", actorId: "calling-service", organizationId: orgId, action: "number.bought", target: bought.id },
      });
    });
    return { vapiPhoneNumberId: bought.id, e164: bought.number, alreadyProvisioned: false };
  });
}

/**
 * Release the dedicated number of `orgId`, also one that was bought but never saved.
 * Idempotent: without a number it does nothing.
 */
export async function releaseForOrg(orgId: string): Promise<{ released: boolean }> {
  return oneAtATime(orgId, async () => {
    const row = await prisma.orgVapiNumber.findUnique({ where: { organizationId: orgId } });
    const live = row && row.status !== "RELEASED";
    // An old number of Vapi's own never was at Twilio.
    const twilio = live && row.provider !== "twilio" ? null : await twilioKeys();
    if (live && row.provider === "twilio" && !twilio) throw new Error("No Twilio account is set");

    if (live) await vapiReleaseNumber(row.vapiPhoneNumberId);
    if (twilio) {
      await giveBackByName(twilio, orgId);
      // Still there under another name: we would go on paying for it.
      if (live && row.provider === "twilio" && (await findNumbers(twilio, { e164: row.e164 })).length) {
        throw new Error(`the number of org ${orgId} has another name at Twilio`);
      }
    }
    if (!live) return { released: false };

    await prisma.$transaction(async (tx: Pick<typeof prisma, "orgVapiNumber" | "organization" | "auditLog">) => {
      await tx.orgVapiNumber.update({
        where: { organizationId: orgId },
        data: { status: "RELEASED", releasedAt: new Date() },
      });
      await tx.organization.update({
        where: { id: orgId },
        data: { vapiPhoneNumberId: null, vapiPhoneNumber: null },
      });
      await tx.auditLog.create({
        data: { actorType: "SYSTEM", actorId: "calling-service", organizationId: orgId, action: "number.released", target: row.vapiPhoneNumberId },
      });
    });
    return { released: true };
  });
}

/**
 * Replaces a POOL number: buys the new one, gives the old one back, then saves. The
 * new one's name holds the date of the last change, so a retry finds it.
 */
export async function rotatePoolNumber(poolRowId: string): Promise<void> {
  // Before anything is given back.
  if (!NUMBER_PURCHASES_ENABLED) throw new NumberPurchasesOffError();
  await oneAtATime(`pool:${poolRowId}`, async () => {
    const row = await prisma.orgVapiNumber.findUnique({ where: { id: poolRowId } });
    if (row?.status !== "POOL") return;

    const since = (row.lastRotatedAt ?? row.provisionedAt).getTime();
    const bought = await acquireNumber(`pool:${row.id}:${since}`, row.areaCode ?? DEFAULT_AREA_CODE);
    await vapiReleaseNumber(row.vapiPhoneNumberId);
    const twilio = row.provider === "twilio" ? await twilioKeys() : null;
    if (twilio) {
      for (const old of await findNumbers(twilio, { e164: row.e164 })) {
        // Given back by an earlier try and sold again, now to a customer of ours.
        if (!old.name.startsWith(numberName("pool:"))) logger.error({ sid: old.sid }, "[numbers] replaced number not given back: not a pool number");
        else await giveNumberBack(twilio, old.sid);
      }
    }

    await prisma.orgVapiNumber.update({
      where: { id: row.id },
      data: {
        vapiPhoneNumberId: bought.id,
        e164: bought.number,
        provider: "twilio",
        areaCode: bought.areaCode,
        lastRotatedAt: new Date(),
        spamScore: 0,
      },
    });
  });
}

/**
 * Add a new POOL number with the given area code. Used during seeding /
 * topping up the pool. Each POOL number gets its own sentinel org row to
 * satisfy the @unique constraint until the schema is relaxed.
 */
export async function addPoolNumber(areaCode = DEFAULT_AREA_CODE): Promise<string> {
  if (!NUMBER_PURCHASES_ENABLED) throw new NumberPurchasesOffError();
  const sentinelSuffix = `${countryOf(areaCode) ? areaCode : DEFAULT_AREA_CODE}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const sentinelOrgId = await ensurePoolSentinelOrg(sentinelSuffix);

  const bought = await acquireNumber(sentinelOrgId, areaCode);

  const row = await prisma.orgVapiNumber.create({
    data: {
      organizationId: sentinelOrgId,
      vapiPhoneNumberId: bought.id,
      e164: bought.number,
      provider: "twilio",
      status: "POOL",
      monthlyCostCents: DEFAULT_NUMBER_COST_CENTS,
      provisionedAt: new Date(),
      areaCode: bought.areaCode,
    },
  });
  return row.id;
}

/**
 * Pick a pool number for a trial-org call. Best-effort area-code match;
 * falls back to any POOL row.
 */
export async function pickPoolNumber(preferredAreaCode?: string): Promise<{
  vapiPhoneNumberId: string;
  e164: string;
} | null> {
  if (preferredAreaCode) {
    const match = await prisma.orgVapiNumber.findFirst({
      where: { status: "POOL", areaCode: preferredAreaCode },
      orderBy: { lastRotatedAt: "desc" },
    });
    if (match) {
      return {
        vapiPhoneNumberId: match.vapiPhoneNumberId,
        e164: match.e164,
      };
    }
  }
  const any = await prisma.orgVapiNumber.findFirst({
    where: { status: "POOL" },
    orderBy: { lastRotatedAt: "desc" },
  });
  if (!any) return null;
  return { vapiPhoneNumberId: any.vapiPhoneNumberId, e164: any.e164 };
}

/**
 * Returns POOL rows that need rotation:
 *   - lastRotatedAt is null OR older than POOL_ROTATE_THRESHOLD_DAYS
 *   - OR spamScore exceeds POOL_SPAM_SCORE_THRESHOLD
 */
export async function findPoolNumbersDueForRotation(): Promise<string[]> {
  const cutoff = new Date(Date.now() - POOL_ROTATE_THRESHOLD_DAYS * 24 * 60 * 60 * 1000);
  const rows = await prisma.orgVapiNumber.findMany({
    where: {
      status: "POOL",
      OR: [
        { lastRotatedAt: null },
        { lastRotatedAt: { lt: cutoff } },
        { spamScore: { gte: POOL_SPAM_SCORE_THRESHOLD } },
      ],
    },
    select: { id: true },
  });
  return rows.map((r: { id: string }) => r.id);
}

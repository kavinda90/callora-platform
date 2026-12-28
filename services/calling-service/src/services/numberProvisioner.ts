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
 * checkout never buy two numbers. Each purchase is saved as a NumberPurchase before
 * Twilio is asked, and Twilio holds our name for each number: after a crash the next
 * try finds what was bought and goes on from there (CAL-118, CAL-246). `findLeftNumbers`
 * finds daily what nobody gave back.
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

import { callCountry, findBlockedOrgs, isOrgBlocked, logger, prisma } from "@callora/shared";
import { UnrecoverableError } from "bullmq";
import { NUMBER_PURCHASES_ENABLED } from "../lib/numberPurchases.js";
import { assertVapiReady, findNumber, importNumber, releaseNumber as vapiReleaseNumber, type VapiNumber } from "./vapiClient.js";
import { TwilioError, buyNumber, findNumbers, giveNumberBack, listNumbers, searchNumber, twilioKeys, type TwilioKeys, type TwilioNumber } from "./twilioClient.js";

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

/** Being bought or released right now, or Twilio may still be working on it: try again later. */
export class NumberBusyError extends Error {
  constructor(message = "This number is being bought or released") {
    super(message);
    this.name = "NumberBusyError";
  }
}

export const LOCK_MS = 240_000;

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
    { timeout: LOCK_MS, maxWait: 10_000 }
  );
}

const PREFIX = "callora:";
/** Our name for a number at Twilio, which allows 64 characters. */
const numberName = (key: string) => `${PREFIX}${key}`.slice(0, 64);

/** Twilio's list may be late. The queue's five tries take 15 minutes, so the last one comes after this. */
const SETTLE_MS = 10 * 60_000;

interface Purchase {
  id: string;
  name: string;
  accountSid: string;
  startedAt: Date;
  twilioSid: string | null;
  e164: string | null;
}

/** The purchase called `name` that wasn't given back yet. */
const openPurchase = (name: string): Promise<Purchase | null> =>
  prisma.numberPurchase.findFirst({ where: { name, givenBackAt: null }, orderBy: { startedAt: "desc" } });

function assertSameAccount(twilio: TwilioKeys | null, purchase: Purchase): asserts twilio is TwilioKeys {
  if (!twilio) throw new Error("No Twilio account is set");
  if (purchase.accountSid !== twilio.accountSid) {
    throw new Error(`${purchase.name} was bought in another Twilio account than the one that is set`);
  }
}

/** What we have at Twilio under `name`. Throws while that isn't certain. */
async function ownNumbers(twilio: TwilioKeys, name: string, purchase: Purchase | null): Promise<TwilioNumber[]> {
  if (purchase) assertSameAccount(twilio, purchase);
  const listed = await findNumbers(twilio, { name });
  if (listed.length > 1) logger.error({ name, sids: listed.map((n) => n.sid) }, "[numbers] more than one number was bought");
  if (listed.length || !purchase) return listed;

  const fresh = Date.now() - purchase.startedAt.getTime() < SETTLE_MS;
  const { twilioSid: sid, e164 } = purchase;
  if (!sid || !e164) {
    if (fresh) throw new NumberBusyError(`Not known yet whether ${name} was bought`);
    return [];
  }
  const renamed = (await findNumbers(twilio, { e164 })).find((n) => n.sid === sid);
  if (renamed?.name.startsWith(PREFIX)) {
    logger.error({ name, sid, now: renamed.name }, "[numbers] this number was given to someone else");
    return [];
  }
  return renamed || fresh ? [{ sid, e164, name }] : [];
}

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
  const purchase = await openPurchase(name);
  let [number] = await ownNumbers(twilio, name, purchase);
  if (number) {
    const found = { twilioSid: number.sid, e164: number.e164 };
    if (!purchase) await prisma.numberPurchase.create({ data: { name, accountSid: twilio.accountSid, startedAt: new Date(), ...found } });
    else if (!purchase.twilioSid) await prisma.numberPurchase.update({ where: { id: purchase.id }, data: found });
  } else {
    if (purchase) await closePurchase(purchase.id);
    const areaCode = countryOf(wantedAreaCode) ? wantedAreaCode : DEFAULT_AREA_CODE;
    const e164 = await searchNumber(twilio, { country: countryOf(areaCode) ?? "US", areaCode });
    const { id } = await prisma.numberPurchase.create({ data: { name, accountSid: twilio.accountSid, startedAt: new Date() } });
    try {
      number = await buyNumber(twilio, { name, e164 });
    } catch (err) {
      // Refused, so nothing was bought. After any other error we don't know.
      const status = err instanceof TwilioError ? err.httpStatus : undefined;
      if (status && status >= 400 && status < 500 && status !== 408) await closePurchase(id);
      throw err;
    }
    await prisma.numberPurchase.update({ where: { id }, data: { twilioSid: number.sid, e164: number.e164 } });
  }
  const { e164 } = number;
  const imported = (await findNumber(e164)) ?? (await importNumber({ e164, name, twilio }));
  return { ...imported, areaCode: e164.slice(2, 5) };
}

const closePurchase = (id: string) => prisma.numberPurchase.update({ where: { id }, data: { givenBackAt: new Date() } });

/** Takes what was bought under `name` out of Vapi and gives it back to Twilio. */
async function giveBack(name: string): Promise<void> {
  const purchase = await openPurchase(name);
  if (!purchase) return;
  const twilio = await twilioKeys();
  assertSameAccount(twilio, purchase);
  for (const own of await ownNumbers(twilio, name, purchase)) {
    const imported = await findNumber(own.e164);
    if (imported) await vapiReleaseNumber(imported.id);
    await giveNumberBack(twilio, own.sid);
  }
  await closePurchase(purchase.id);
}

/** Takes the row's number out of Vapi, unless it was given to another customer by hand. */
async function removeFromVapi(row: { id: string; vapiPhoneNumberId: string }): Promise<void> {
  const others = await prisma.orgVapiNumber.count({
    where: { id: { not: row.id }, vapiPhoneNumberId: row.vapiPhoneNumberId, status: { not: "RELEASED" } },
  });
  if (others) logger.error({ row: row.id }, "[numbers] left in Vapi: someone else uses this number");
  else await vapiReleaseNumber(row.vapiPhoneNumberId);
}

type Setup = Pick<typeof prisma, "tenantProvisioning">;

/** Onboarding waits for this (CAL-179). Not every customer has a row. */
async function numberReady(db: Setup, orgId: string, number: { vapiPhoneNumberId: string; e164: string }): Promise<void> {
  const row = await db.tenantProvisioning.findUnique({ where: { organizationId: orgId }, select: { status: true, steps: true, vapiPhoneNumberId: true } });
  if (!row || (row.status === "READY" && row.vapiPhoneNumberId === number.vapiPhoneNumberId)) return;
  const steps = row.steps && typeof row.steps === "object" ? (row.steps as Record<string, string>) : {};
  await db.tenantProvisioning.updateMany({
    where: { organizationId: orgId },
    data: {
      status: "READY",
      vapiPhoneNumberId: number.vapiPhoneNumberId,
      vapiPhoneE164: number.e164,
      failureReason: null,
      provisionedAt: new Date(),
      // The assistant is made for each call, so nothing is left to do after the number.
      steps: { ...steps, phoneNumber: "done", assistant: "done", attach: "done" },
    },
  });
}

/** The queue has given up, or `null`: nothing was tried. The vendor's error is in the log, not on the page. */
export async function setupStopped(orgId: string, failureReason: string | null): Promise<void> {
  await prisma.tenantProvisioning.updateMany({
    where: { organizationId: orgId, status: { in: failureReason ? ["PENDING", "PROVISIONING"] : ["PROVISIONING"] } },
    data: { status: failureReason ? "FAILED" : "PENDING", failureReason },
  });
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
  const told = !(await prisma.tenantProvisioning.count({ where: { organizationId: orgId, status: { not: "READY" } } }));
  if (existing && told) return existing;
  if (!existing && !NUMBER_PURCHASES_ENABLED) throw new NumberPurchasesOffError();
  if (!existing && getProvisioningMode() === "byo") {
    throw new Error(`BYO number not configured for org ${orgId}`);
  }

  return oneAtATime(orgId, async () => {
    const meanwhile = await active();
    if (meanwhile) {
      // Under the lock: a release could be taking it away.
      await numberReady(prisma, orgId, meanwhile);
      return meanwhile;
    }

    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { gdprDeletedAt: true },
    });
    if (!org) throw new Error(`org ${orgId} not found`);
    const blocked = Boolean(org.gdprDeletedAt) || (await isOrgBlocked(orgId));
    // An earlier try may have bought one.
    if (blocked) await giveBack(numberName(orgId));
    if (org.gdprDeletedAt) throw new Error(`org ${orgId} is closed`); // CAL-070
    // Unrecoverable, so the queue doesn't retry into a later payment (CAL-124).
    if (blocked) throw new UnrecoverableError(`org ${orgId} is blocked`);

    await prisma.tenantProvisioning.updateMany({
      where: { organizationId: orgId, status: { in: ["PENDING", "FAILED"] } },
      data: { status: "PROVISIONING", failureReason: null },
    });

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
    await prisma.$transaction(async (tx: Pick<typeof prisma, "orgVapiNumber" | "organization" | "auditLog"> & Setup) => {
      await numberReady(tx, orgId, { vapiPhoneNumberId: bought.id, e164: bought.number });
      await tx.orgVapiNumber.upsert({
        where: { organizationId: orgId },
        create: { organizationId: orgId, ...data },
        update: { ...data, releasedAt: null, releaseAfter: null },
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

const KEEP_AFTER_CANCEL_MS = 30 * 24 * 60 * 60_000;

/** A number in use by a customer whose subscription has ended. */
const CANCELLED = {
  status: "ACTIVE" as const,
  organization: { status: { in: ["CANCELED" as const, "SUSPENDED" as const] }, subscription: { status: "CANCELED" as const } },
};

/** Notes when a cancelled customer's number goes, and forgets it for one who came back. */
async function planReleases(): Promise<string[]> {
  const now = Date.now();
  await prisma.orgVapiNumber.updateMany({
    where: { status: "ACTIVE", releaseAfter: { not: null }, NOT: CANCELLED },
    data: { releaseAfter: null },
  });
  await prisma.orgVapiNumber.updateMany({
    where: { releaseAfter: null, ...CANCELLED },
    data: { releaseAfter: new Date(now + KEEP_AFTER_CANCEL_MS) },
  });
  const due: { organizationId: string }[] = await prisma.orgVapiNumber.findMany({
    where: { releaseAfter: { lte: new Date(now) }, ...CANCELLED },
    select: { organizationId: true },
  });
  return due.map((row) => row.organizationId);
}

/**
 * Release the dedicated number of `orgId`, also one that was bought but never saved.
 * Idempotent: without a number it does nothing. A number in use only goes when the
 * customer is deleted, or was cancelled 30 days ago (D-024): it may not come back.
 * Saved before a vendor is asked: a customer who comes back halfway can get a number (CAL-247).
 */
export async function releaseForOrg(orgId: string): Promise<{ released: boolean }> {
  return oneAtATime(orgId, async () => {
    const row = await prisma.orgVapiNumber.findUnique({ where: { organizationId: orgId } });
    if (row?.status === "POOL") throw new UnrecoverableError("A pool number isn't released, only replaced");
    const live = row && row.status !== "RELEASED";
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { gdprDeletedAt: true } });
    const left =
      !org ||
      Boolean(org.gdprDeletedAt) ||
      (live
        ? (await prisma.orgVapiNumber.count({ where: { organizationId: orgId, releaseAfter: { lte: new Date() }, ...CANCELLED } })) > 0
        : await isOrgBlocked(orgId));
    if (!left) {
      logger.warn({ orgId }, "[numbers] not released: still a customer");
      return { released: false };
    }
    const name = numberName(orgId);
    if (live && row.provider === "twilio") {
      // Else we would call it released and go on paying for it.
      if (!(await prisma.numberPurchase.count({ where: { name } }))) throw new Error(`no purchase is saved for the number of org ${orgId}`);
      const purchase = await openPurchase(name);
      if (purchase) assertSameAccount(await twilioKeys(), purchase);
    }
    if (live) {
      await prisma.$transaction(async (tx: Pick<typeof prisma, "orgVapiNumber" | "organization" | "auditLog"> & Setup) => {
        // PENDING: someone who comes back can start again.
        await tx.tenantProvisioning.updateMany({
          where: { organizationId: orgId, status: "READY" },
          data: { status: "PENDING", vapiPhoneNumberId: null, vapiPhoneE164: null, provisionedAt: null },
        });
        await tx.orgVapiNumber.update({
          where: { organizationId: orgId },
          data: { status: "RELEASED", releasedAt: new Date(), releaseAfter: null },
        });
        await tx.organization.update({
          where: { id: orgId },
          data: { vapiPhoneNumberId: null, vapiPhoneNumber: null },
        });
        await tx.auditLog.create({
          data: { actorType: "SYSTEM", actorId: "calling-service", organizationId: orgId, action: "number.released", target: row.vapiPhoneNumberId },
        });
      });
    }
    // After a failure, the next try or the daily job finds the open purchase.
    await giveBack(name);
    // Again for a released one: an old number of Vapi's has no purchase to find it by.
    if (row && (live || row.provider !== "twilio")) await removeFromVapi(row);
    return { released: Boolean(live) };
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
    const newKey = `pool:${row.id}:${since}`;
    // By the names it can have, not by its digits: Twilio may have sold those again.
    const old: Purchase[] = await prisma.numberPurchase.findMany({
      where: {
        givenBackAt: null,
        OR: [{ name: numberName(row.organizationId) }, { name: { startsWith: numberName(`pool:${row.id}:`) } }],
        NOT: { name: numberName(newKey) },
      },
    });
    // Before the purchase: the old number couldn't be given back after it.
    const twilio = await twilioKeys();
    if (twilio && old.some((p) => p.accountSid !== twilio.accountSid)) {
      throw new Error("The old number was bought in another Twilio account than the one that is set");
    }
    const bought = await acquireNumber(newKey, row.areaCode ?? DEFAULT_AREA_CODE);
    for (const { name } of old) await giveBack(name);
    await removeFromVapi(row);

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
 * satisfy the @unique constraint until the schema is relaxed. Goes on with an
 * interrupted purchase first, whatever its area code.
 */
export async function addPoolNumber(areaCode = DEFAULT_AREA_CODE): Promise<string> {
  if (!NUMBER_PURCHASES_ENABLED) throw new NumberPurchasesOffError();
  return oneAtATime("pool", async () => {
    const [interrupted] = await unsavedPoolNumbers();
    const wanted = countryOf(areaCode) ? areaCode : DEFAULT_AREA_CODE;
    const suffix = interrupted ?? `${wanted}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const bought = await acquireNumber(`${POOL_ORG_PREFIX}${suffix}`, areaCode);
    const row = await prisma.orgVapiNumber.create({
      data: {
        organizationId: await ensurePoolSentinelOrg(suffix),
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
  });
}

/** Numbers that were bought to add to the pool, but aren't in it. Without the prefix. */
async function unsavedPoolNumbers(): Promise<string[]> {
  const prefix = numberName(POOL_ORG_PREFIX);
  const open: Purchase[] = await prisma.numberPurchase.findMany({
    where: { givenBackAt: null, name: { startsWith: prefix } },
    orderBy: { startedAt: "asc" },
  });
  const suffixes = open.map((p) => p.name.slice(prefix.length));
  const saved: { organizationId: string }[] = await prisma.orgVapiNumber.findMany({
    where: { organizationId: { in: suffixes.map((x) => `${POOL_ORG_PREFIX}${x}`) } },
    select: { organizationId: true },
  });
  return suffixes.filter((x) => !saved.some((row) => row.organizationId === `${POOL_ORG_PREFIX}${x}`));
}

/**
 * Customers whose number has to be given back: deleted ones, those cancelled 30 days
 * ago, and blocked ones whose
 * purchase was never finished. Reports the other unfinished purchases (CAL-246).
 */
export async function findLeftNumbers(): Promise<string[]> {
  const anHourAgo = new Date(Date.now() - 60 * 60_000);
  const deleted: { organizationId: string }[] = await prisma.orgVapiNumber.findMany({
    where: { status: { not: "RELEASED" }, organization: { gdprDeletedAt: { not: null } } },
    select: { organizationId: true },
  });
  const open: Purchase[] = await prisma.numberPurchase.findMany({
    where: { givenBackAt: null, startedAt: { lt: anHourAgo }, NOT: { name: { startsWith: numberName("pool:") } } },
  });
  const buyers = open.map((p) => p.name.slice(PREFIX.length));
  const active: { organizationId: string }[] = await prisma.orgVapiNumber.findMany({
    where: { organizationId: { in: buyers }, status: "ACTIVE" },
    select: { organizationId: true },
  });
  const finished = new Set(active.map((row) => row.organizationId));
  const unfinished = buyers.filter((id) => !finished.has(id));
  const blocked = await findBlockedOrgs(unfinished);

  const pool: Purchase[] = await prisma.numberPurchase.findMany({
    where: { givenBackAt: null, startedAt: { lt: anHourAgo }, name: { startsWith: numberName("pool:") } },
  });
  const inPool: { e164: string }[] = await prisma.orgVapiNumber.findMany({ where: { status: "POOL" }, select: { e164: true } });
  const digits = new Set(inPool.map((row) => row.e164));

  const waiting = [
    ...unfinished.filter((id) => !blocked.has(id)),
    ...pool.filter((p) => !p.e164 || !digits.has(p.e164)).map((p) => p.name.slice(PREFIX.length)),
  ];
  if (waiting.length) logger.error({ waiting }, "[numbers] bought or asked for, but not in use");
  return [...new Set([...deleted.map((row) => row.organizationId), ...(await planReleases()), ...blocked])];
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

/**
 * Reports each of our numbers at Twilio that no open purchase knows: Twilio's list
 * showed it too late, and we pay for it. Nothing is given back.
 */
export async function reportUnknownNumbers(): Promise<number> {
  const twilio = await twilioKeys();
  if (!twilio) return 0;
  const { numbers, complete } = await listNumbers(twilio);
  const open: Purchase[] = await prisma.numberPurchase.findMany({ where: { givenBackAt: null } });
  const known = new Set(open.map((p) => p.twilioSid ?? p.name));
  const unknown = numbers.filter((n) => n.name.startsWith(PREFIX) && !known.has(n.sid) && !known.has(n.name));
  if (unknown.length) logger.error({ sids: unknown.map((n) => n.sid) }, "[numbers] paid for at Twilio, but no purchase is open");
  if (!complete) logger.error("[numbers] Twilio has more than 1000 numbers: not all were checked");
  return unknown.length;
}

// CAL-097 real-database check: an opt-out holds however the number is written.
// The digit comparison is raw SQL, the platform list uses a range on text, and
// the other two go through the real Prisma client, none of which the in-memory
// database shows. Calls the built `findOptOut`, `isBlacklisted` and the spoken
// opt-out against a migrated Postgres. Nothing is dialled.
//
// Run after shared is built (with the generated client copied into shared/dist)
// and calling-service is built:
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/opt-outs.check.mjs
//
// The name does not match tests/**/*.test.ts, so `npm run test:all` skips it.
// It never skips: without a local DATABASE_URL it exits 1. It removes its rows.
//
// This file runs itself as a child with a kill timer.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// Nothing here may leave this machine.
require("../_setup/network-guard.cjs");

const PREFIX = "opt-outs check";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CHILD_TIMEOUT_MS = 90_000;
const SELF = fileURLToPath(import.meta.url);
const ROLE = process.env.CAL097_CHECK_ROLE ?? "parent";

function refuse(reason) {
  console.error(`${PREFIX}: FAILED: ${reason}`);
  process.exit(1);
}

// Checked before anything is loaded: the Prisma client reads env files on load.
function assertLocalDatabase() {
  const raw = process.env.DATABASE_URL;
  if (!raw) refuse("DATABASE_URL is not set");
  let url;
  try {
    url = new URL(raw);
  } catch {
    refuse("DATABASE_URL is not a URL");
  }
  // A `host` query parameter overrides the host in the authority part.
  if (!LOCAL_HOSTS.has(url.hostname) || url.searchParams.has("host")) {
    refuse("DATABASE_URL must point at localhost; this check writes and deletes rows");
  }
}

function parent() {
  assertLocalDatabase();
  const child = spawnSync(process.execPath, [SELF], {
    env: {
      PATH: process.env.PATH,
      NODE_PATH: process.env.NODE_PATH ?? "",
      DATABASE_URL: process.env.DATABASE_URL,
      CAL097_CHECK_ROLE: "child",
      NODE_ENV: "test",
      SECRETS_BACKEND: "env",
      PLATFORM_JWT_SECRET: randomBytes(24).toString("hex"),
      DNC_HASH_PEPPER: randomBytes(24).toString("hex"),
      VAPI_PRIVATE_KEY: `fake-vapi-${randomBytes(12).toString("hex")}`,
    },
    stdio: "inherit",
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (child.error?.code === "ETIMEDOUT") {
    refuse(`the process did not exit within ${CHILD_TIMEOUT_MS / 1000}s`);
  }
  if (child.status !== 0) refuse(`exit status ${child.status ?? child.signal}`);
  console.log(`${PREFIX}: PASSED`);
}

// ── Numbers ─────────────────────────────────────────────────────────────────

/** Frozen copy of what code before CAL-097 stored or hashed for a typed number. */
function formerlyStored(raw) {
  let p = raw.replace(/[^0-9+]/g, "");
  if (!p.startsWith("+")) {
    if (p.length === 10) p = "+1" + p;
    else if (p.length === 11 && p.startsWith("1")) p = "+" + p;
  }
  return p;
}

const digits = (n) => Array.from({ length: n }, () => randomInt(10)).join("");
const fullWidth = (s) => s.replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)));

/** A North American number and every way the parser's table writes it. */
function northAmerican() {
  const a = `${2 + randomInt(8)}${digits(2)}`;
  const e = `${2 + randomInt(8)}${digits(2)}`;
  const l = String(randomInt(10, 9_990)).padStart(4, "0");
  const plain = `+1${a}${e}${l}`;
  const neighbour = `+1${a}${e}${String(Number(l) + 1).padStart(4, "0")}`;
  const forms = [
    { typed: plain },
    { typed: `${a}${e}${l}` },
    { typed: `(${a}) ${e}-${l}` },
    { typed: `${a}.${e}.${l}` },
    { typed: `1-${a}-${e}-${l}` },
    { typed: `+1 ${a} ${e} ${l}` },
    { typed: `(+1) ${a} ${e} ${l}` },
    { typed: `001${a}${e}${l}` },
    { typed: `+001${a}${e}${l}` },
    { typed: `+1 ${a} ${e} ${l} ext 5`, extension: true },
    { typed: `${a}-${e}-${l} x5`, extension: true },
    { typed: `${a}-${e}-${l} #5`, extension: true },
    { typed: `${plain};ext=5`, extension: true },
    { typed: `+1 ${a} ${e} ${l} extension 12345`, extension: true },
    { typed: fullWidth(`${a}${e}${l}`), fullWidth: true },
    { typed: `${a}${e}${fullWidth(l)}`, fullWidth: true },
    { typed: `${a}-${e}-${l} mobile` },
    { typed: `tel:${plain}` },
  ];
  return { name: "North American", plain, neighbour, forms };
}

/** A British number, also typed as at home. */
function british() {
  const x = `79${digits(2)}`;
  const y = String(randomInt(10, 9_990)).padStart(4, "0");
  const plain = `+4420${x}${y}`;
  const neighbour = `+4420${x}${String(Number(y) + 1).padStart(4, "0")}`;
  const forms = [
    { typed: plain },
    { typed: `+44 20 ${x} ${y}` },
    { typed: `+44 (0)20 ${x} ${y}` },
    { typed: `+44020${x}${y}` },
    { typed: `0044 20 ${x} ${y}` },
    { typed: `+0044 20 ${x} ${y}` },
    { typed: `011 44 20 ${x} ${y}` },
    { typed: `020 ${x} ${y}` },
    { typed: `(020) ${x}-${y}` },
    { typed: `+44 20 ${x} ${y} ext 5`, extension: true },
    { typed: fullWidth(`+4420${x}${y}`), fullWidth: true },
  ];
  return { name: "British", plain, neighbour, forms };
}

// ── The assertions ──────────────────────────────────────────────────────────

async function child() {
  assertLocalDatabase();
  const calling = createRequire(require.resolve("../../services/calling-service/package.json"));
  const shared = require("../../shared/dist/index.js");
  const prisma = require("../../shared/dist/prisma/index.js").default;
  const { findOptOut } = require("../../services/calling-service/dist/compliance/optOut.js");
  const { handleTranscriptTurn } = require("../../services/calling-service/dist/services/callSignals.js");
  // The spoken opt-out ends the call at the vendor: answered here, never sent.
  const hungUp = [];
  calling("axios").post = async (url) => (hungUp.push(url), { status: 200, data: {} });

  const hash = (text) => createHash("sha256").update(`${process.env.DNC_HASH_PEPPER}|${text}`).digest("hex");
  const run = `cal097${randomBytes(5).toString("hex")}`;
  const started = new Date(Date.now() - 1_000);
  const A = `${run}a`;
  const B = `${run}b`;
  const campaignOf = (org) => `${org}c`;
  /** Every platform row this check can have written, to remove at the end. */
  const platformPhones = new Set();
  let seq = 0;

  // ── Writing each list, as a row is stored ──
  const lead = (org, phone, extra = {}) =>
    prisma.lead.create({
      data: {
        id: `${run}l${++seq}`,
        organizationId: org,
        campaignId: campaignOf(org),
        businessName: "check",
        phone,
        ...extra,
      },
    });
  const listed = {
    "marked lead": {
      source: /^lead_do_not_call$/,
      add: async (org, typed) => {
        const row = await lead(org, typed, { doNotCall: true });
        return () => prisma.lead.delete({ where: { id: row.id } });
      },
    },
    Blacklist: {
      source: /^blacklist$/,
      add: async (org, typed) => {
        const row = await prisma.blacklist.create({ data: { organizationId: org, phoneNumber: typed } });
        return () => prisma.blacklist.delete({ where: { id: row.id } });
      },
    },
    "organisation's list": {
      source: /^dnc_tenant:/,
      hashed: true,
      add: async (org, stored) => {
        const row = await prisma.dNCEntry.create({
          data: { organizationId: org, phoneHash: hash(stored), source: "TENANT_UPLOAD" },
        });
        return () => prisma.dNCEntry.delete({ where: { id: row.id } });
      },
    },
    "platform list": {
      source: /^dnc_platform:/,
      platform: true,
      add: async (_org, stored, extra = {}) => {
        platformPhones.add(stored);
        const row = await prisma.dncEntry.create({ data: { phoneE164: stored, source: "manual", ...extra } });
        return () => prisma.dncEntry.delete({ where: { id: row.id } });
      },
    },
  };

  /** What can be in a list for this typed text: the text itself, or what code wrote for it. */
  function storedAs(list, form) {
    if (!list.hashed && !list.platform) return [form.typed];
    const out = new Set();
    // Written by the new code: the number as the parser read it.
    const read = shared.phonesToBlock(form.typed);
    if ("phones" in read) out.add(read.phones[0].e164);
    // Written by the old code. The plan's "Rows already stored" leaves out a
    // hashed entry with an extension and digits typed partly full-width.
    // Nor is this counted: a number without + or 1 whose extension the old code
    // glued on. It is no E.164 number, so no call to it could have opted out.
    const old = formerlyStored(form.typed);
    const glued = form.extension && !old.startsWith("+");
    if (!form.fullWidth && !glued && !(list.hashed && form.extension)) out.add(old);
    return [...out];
  }

  const cases = [];
  const check = (name, fn) => cases.push([name, fn]);
  const optOut = (phone, org = A) => findOptOut(prisma, phone, org);
  const blockedBy = async (phone, org, pattern, what) => {
    const found = await optOut(phone, org);
    assert.ok(found, `${what}: not blocked`);
    assert.match(found.source, pattern, what);
  };
  const clear = async (phone, org, what) => assert.equal(await optOut(phone, org), null, `${what}: blocked`);

  check("control: nothing is blocked before anything is listed", async () => {
    for (const n of [northAmerican(), british()]) {
      await clear(n.plain, A, n.name);
      await clear(n.neighbour, B, n.name);
    }
  });

  // Every form of the table, on each list, against the plain number.
  for (const make of [northAmerican, british]) {
    for (const [listName, list] of Object.entries(listed)) {
      check(`${listName}: every written form of a ${make().name} number blocks it and no similar one`, async () => {
        const n = make();
        const missed = [];
        let tried = 0;
        for (const form of n.forms) {
          for (const stored of storedAs(list, form)) {
            const remove = await list.add(A, stored);
            const what = `typed ${JSON.stringify(form.typed)}, stored ${JSON.stringify(stored)}`;
            const found = await optOut(n.plain);
            if (!found || !list.source.test(found.source)) missed.push(what);
            await clear(n.neighbour, A, `similar number, ${what}`);
            await remove();
            tried++;
          }
        }
        assert.deepEqual(missed, [], `not blocked (${missed.length} of ${tried})`);
        assert.ok(tried >= n.forms.length - 3, `only ${tried} rows tried`);
        await clear(n.plain, A, "after the rows are removed");
      });
    }
  }

  check("platform list: the range finds an extension stuck to the end, with or without the zero", async () => {
    const n = british();
    for (const stored of [`${n.plain}1234567`, `+440${n.plain.slice(3)}5`]) {
      const remove = await listed["platform list"].add(A, stored);
      await blockedBy(n.plain, A, /^dnc_platform:/, stored);
      await clear(n.neighbour, A, stored);
      await remove();
    }
    // A shorter entry, or one a digit off, is another number.
    for (const stored of [n.plain.slice(0, -1), n.neighbour]) {
      const remove = await listed["platform list"].add(A, stored);
      await clear(n.plain, A, stored);
      await remove();
    }
  });

  check("platform list: blocks until it expires, and every organisation", async () => {
    const n = northAmerican();
    const add = (extra) => listed["platform list"].add(A, n.plain, extra);
    let remove = await add({ expiresAt: new Date(Date.now() - 60_000) });
    await clear(n.plain, A, "expired");
    await remove();
    for (const expiresAt of [new Date(Date.now() + 3_600_000), null]) {
      remove = await add({ expiresAt });
      await blockedBy(n.plain, A, /^dnc_platform:manual$/, String(expiresAt));
      await blockedBy(n.plain, B, /^dnc_platform:manual$/, String(expiresAt));
      await remove();
    }
  });

  check("a deleted lead that opted out still blocks; a removed Blacklist row doesn't", async () => {
    const n = northAmerican();
    const removeLead = await lead(A, `(${n.plain.slice(2, 5)}) ${n.plain.slice(5)}`, {
      doNotCall: true,
      deletedAt: new Date(),
    });
    await blockedBy(n.plain, A, /^lead_do_not_call$/, "deleted lead");
    await prisma.lead.delete({ where: { id: removeLead.id } });

    const row = await prisma.blacklist.create({
      data: { organizationId: A, phoneNumber: n.plain, deletedAt: new Date() },
    });
    await clear(n.plain, A, "removed Blacklist row");
    assert.equal(await shared.isBlacklisted(prisma, A, n.plain), false);
    await prisma.blacklist.delete({ where: { id: row.id } });
  });

  check("a short number typed with a zero blocks, on a lead and on the Blacklist", async () => {
    for (const [typed, phone] of [["+49 (0)30 1234", "+49301234"], ["+43 (0)1 12345", "+43112345"]]) {
      for (const name of ["marked lead", "Blacklist"]) {
        const remove = await listed[name].add(A, typed);
        await blockedBy(phone, A, listed[name].source, `${name}, ${typed}`);
        await remove();
      }
    }
  });

  // normalize() takes quadratic time on a long run of accents: half a minute for this one.
  check("a huge entry doesn't slow the check down", async () => {
    const n = northAmerican();
    const accents = "a" + "\u0316\u0301".repeat(140_000);
    const removeRow = await listed.Blacklist.add(A, accents);
    const removeLead = await listed["marked lead"].add(A, accents);
    const from = Date.now();
    await clear(n.plain, A, "huge entry");
    assert.ok(Date.now() - from < 1_000, `took ${Date.now() - from} ms`);
    await removeRow();
    await removeLead();
  });

  check("a lead that has not opted out blocks nothing", async () => {
    const n = northAmerican();
    const row = await lead(A, n.plain, { doNotCall: false });
    await clear(n.plain, A, "unmarked lead");
    await prisma.lead.delete({ where: { id: row.id } });
  });

  // ── Across organisations ──
  for (const [listName, list] of Object.entries(listed).filter(([, l]) => !l.platform)) {
    check(`cross-tenant, ${listName}: B's entry doesn't block or show to A, and A's doesn't reach B`, async () => {
      for (const make of [northAmerican, british]) {
        const n = make();
        const stored = list.hashed ? n.plain : n.forms[2].typed;
        const removeB = await list.add(B, stored);
        await clear(n.plain, A, `B's ${listName}`);
        await blockedBy(n.plain, B, list.source, "B's own");
        await removeB();
        // The same number on both: only the owner of an entry is blocked by it.
        const removeA = await list.add(A, stored);
        await clear(n.plain, B, `A's ${listName}`);
        const again = await list.add(B, stored);
        await removeA();
        await clear(n.plain, A, `only B's ${listName} is left`);
        await again();
      }
    });
  }

  check("isBlacklisted: by digits, for its own organisation only", async () => {
    const n = british();
    const row = await prisma.blacklist.create({ data: { organizationId: B, phoneNumber: n.forms[7].typed } });
    assert.equal(await shared.isBlacklisted(prisma, B, n.plain), true);
    assert.equal(await shared.isBlacklisted(prisma, A, n.plain), false);
    assert.equal(await shared.findBlacklisted(prisma, A, n.plain), null);
    assert.equal((await shared.findBlacklisted(prisma, B, n.plain)).id, row.id);
    assert.equal(await shared.isBlacklisted(prisma, B, n.neighbour), false);
    // Never cleared if it can't be read; never asked without an organisation.
    assert.equal(await shared.isBlacklisted(prisma, A, "call Bob"), true);
    await assert.rejects(() => shared.isBlacklisted(prisma, undefined, n.plain));
    await prisma.blacklist.delete({ where: { id: row.id } });
  });

  check("without an organisation, or with an unreadable number, there is no answer of yes", async () => {
    const n = northAmerican();
    assert.match((await findOptOut(prisma, n.plain, undefined)).source, /^compliance_check_failed/);
    assert.match((await findOptOut(prisma, n.plain, "")).source, /^compliance_check_failed/);
    assert.equal((await findOptOut(prisma, "ask for Bob", A)).source, "unreadable_phone_number");
  });

  check("inside a transaction, an opt-out saved after it began is seen on each list", async () => {
    for (const list of Object.values(listed)) {
      const n = northAmerican();
      let remove;
      await prisma.$transaction(async (tx) => {
        assert.equal(await findOptOut(tx, n.plain, A), null);
        // Committed by another connection while this transaction is open.
        remove = await list.add(A, n.plain);
        assert.match((await findOptOut(tx, n.plain, A))?.source ?? "none", list.source);
      });
      await remove();
    }
  });

  // ── A spoken opt-out, with the real upsert (criteria 11 and 12) ──
  const say = (vapiCallId, eventPhone) => {
    if (eventPhone) platformPhones.add(eventPhone);
    return handleTranscriptTurn({ vapiCallId, role: "user", text: "stop calling me", eventPhone, controlUrl: "https://ws.vapi.ai/x/control" });
  };
  const entry = (phoneE164) => prisma.dncEntry.findUnique({ where: { phoneE164 } });
  async function calledLead(phone) {
    const row = await lead(A, phone, {});
    const vapiCallId = `${run}v${++seq}`;
    await prisma.callLog.create({ data: { leadId: row.id, duration: 0, status: "IN_PROGRESS", vapiCallId } });
    return { row, vapiCallId };
  }

  check("a spoken opt-out on an expired entry makes it permanent with the opt-out as source and date", async () => {
    const n = northAmerican();
    platformPhones.add(n.plain);
    const old = new Date("2020-01-01T00:00:00Z");
    await prisma.dncEntry.create({ data: { phoneE164: n.plain, source: "ftc", addedAt: old, expiresAt: old } });
    await clear(n.plain, A, "expired entry");
    const { vapiCallId } = await calledLead(n.forms[2].typed);

    await say(vapiCallId, n.plain);
    const first = await entry(n.plain);
    assert.match(first.source, /^call_hard_stop:/);
    assert.equal(first.expiresAt, null);
    assert.ok(first.addedAt > started, `date ${first.addedAt.toISOString()}`);
    await blockedBy(n.plain, B, /^dnc_platform:call_hard_stop:/, "a spoken opt-out is platform-wide");

    // A second one, later, keeps the first one's source and date.
    const marked = new Date("2021-02-03T04:05:06Z");
    await prisma.dncEntry.update({
      where: { phoneE164: n.plain },
      data: { source: "call_hard_stop:earlier", addedAt: marked },
    });
    await say(vapiCallId, n.plain);
    const second = await entry(n.plain);
    assert.equal(second.source, "call_hard_stop:earlier");
    assert.equal(second.addedAt.getTime(), marked.getTime());
    assert.ok(hungUp.length >= 2, "the call is ended");
  });

  check("a spoken opt-out saves the event's number and the lead's, and marks the lead", async () => {
    const dialled = northAmerican();
    const onLead = british();
    platformPhones.add(onLead.plain);
    const { row, vapiCallId } = await calledLead(onLead.forms[2].typed);
    await say(vapiCallId, dialled.plain);
    for (const phone of [dialled.plain, onLead.plain]) {
      assert.match((await entry(phone))?.source ?? "none", /^call_hard_stop:/, phone);
    }
    const after = await prisma.lead.findUnique({ where: { id: row.id } });
    assert.equal(after.doNotCall, true);
  });

  check("a spoken opt-out is saved even if the lead's number can't be read", async () => {
    const n = northAmerican();
    const { vapiCallId } = await calledLead("ask for Bob");
    await say(vapiCallId, n.plain);
    assert.match((await entry(n.plain))?.source ?? "none", /^call_hard_stop:/);
    await blockedBy(n.plain, B, /^dnc_platform:/, "unreadable lead");
  });

  check("ten spoken opt-outs at once for a number on no list, and on an ftc entry: saved, right source", async () => {
    for (const before of [null, "ftc"]) {
      for (let round = 0; round < 3; round++) {
        const n = northAmerican();
        platformPhones.add(n.plain);
        if (before) await prisma.dncEntry.create({ data: { phoneE164: n.plain, source: before } });
        const calls = [];
        for (let i = 0; i < 10; i++) calls.push(await calledLead(n.plain));
        await Promise.all(calls.map((c) => say(c.vapiCallId, n.plain)));
        assert.match((await entry(n.plain))?.source ?? "none", /^call_hard_stop:/, `before: ${before}`);
      }
    }
  });

  check("a reply through GoHighLevel stops that person's outreach, and nobody else's", async () => {
    const { handleInboundMessage } = require("../../services/crm-service/dist/services/ghlSync.js");
    const sequence = (id, organizationId, stopOnReply = true) =>
      prisma.outreachSequence.create({ data: { id: `${run}${id}`, organizationId, name: "check", personaFromName: "check", stopOnReply } });
    await prisma.ghlConnection.create({
      data: { organizationId: A, ghlLocationId: run, accessToken: "fake", refreshToken: "fake", tokenExpiresAt: new Date() },
    });
    await sequence("s1", A);
    await sequence("s2", A, false);
    await sequence("s3", B);
    for (const n of [northAmerican(), british()]) {
      const contact = await prisma.contact.create({
        data: { organizationId: A, businessName: "check", ghlContactId: `${run}g${++seq}`, phone: n.forms[2].typed },
      });
      const recipient = (seqId, organizationId, phone, status = "ACTIVE") =>
        prisma.outreachRecipient.create({ data: { sequenceId: `${run}${seqId}`, organizationId, phone, status } });
      const same = [];
      for (const [i, typed] of [...new Set(n.forms.filter((f) => shared.phonesToBlock(f.typed).phones).map((f) => f.typed))].entries()) {
        same.push(await recipient("s1", A, typed, i % 2 ? "PENDING" : "ACTIVE"));
      }
      const others = [
        await recipient("s1", A, n.neighbour), await recipient("s2", A, n.plain),
        await recipient("s3", B, n.plain), await recipient("s1", A, `${n.plain} `, "COMPLETED"),
      ];
      const { stopped } = await handleInboundMessage({ organizationId: A, ghlContactId: contact.ghlContactId, channel: "SMS" });
      assert.equal(stopped, same.length, n.name);
      const after = async (rows) => (await prisma.outreachRecipient.findMany({ where: { id: { in: rows.map((r) => r.id) } } })).map((r) => r.status);
      assert.deepEqual([...new Set(await after(same))], ["REPLIED"]);
      assert.ok(!(await after(others)).includes("REPLIED"), n.name);
    }
  });

  check("the admin list: twelve adds and removals at once, and no answer that isn't true", async () => {
    const platform = createRequire(require.resolve("../../services/platform-service/package.json"));
    const express = platform("express");
    const app = express().use(express.json()).use(require("../../services/platform-service/dist/routes/dnc.js").default);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((ok) => server.once("listening", ok));
    const id = `${run}p`;
    await prisma.platformUser.create({ data: { id, email: `${run}@example.com`, passwordHash: "x" } });
    const authorization = `Bearer ${platform("jsonwebtoken").sign({ id }, process.env.PLATFORM_JWT_SECRET)}`;
    const send = (method, path, body) =>
      fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method, headers: { "content-type": "application/json", authorization }, body: body && JSON.stringify(body),
      }).then((r) => r.status);
    const audits = (action) => prisma.auditLog.count({ where: { actorId: id, action } });
    try {
      const n = northAmerican();
      platformPhones.add(n.plain);
      const add = (more) => send("POST", "/", { phoneE164: n.forms[2].typed, source: "manual", ...more });
      const soon = new Date(Date.now() + 3_600_000).toISOString();
      const first = await Promise.all(Array.from({ length: 12 }, () => add({ expiresAt: soon })));
      assert.deepEqual(first.sort(), [201, ...Array(11).fill(409)]);
      assert.equal(await add(), 200);
      assert.equal((await entry(n.plain)).expiresAt, null);
      assert.equal(await add({ expiresAt: soon }), 409);
      assert.deepEqual([await audits("dnc_added"), await audits("dnc_extended")], [1, 1]);
      await blockedBy(n.plain, A, /^dnc_platform:manual$/, "admin entry");

      const path = `/${encodeURIComponent(n.plain)}`;
      // A change whose audit row can't be written is undone.
      const other = northAmerican().plain;
      platformPhones.add(other);
      await prisma.$executeRawUnsafe(`CREATE FUNCTION "${run}f"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the check'; END $$`);
      try {
        await prisma.$executeRawUnsafe(`CREATE TRIGGER "${run}t" BEFORE INSERT ON "AuditLog" FOR EACH ROW WHEN (NEW."actorId" = '${id}') EXECUTE FUNCTION "${run}f"()`);
        assert.equal(await send("POST", "/", { phoneE164: other, source: "manual" }), 500);
        assert.equal(await send("DELETE", path), 500);
      } finally {
        await prisma.$executeRawUnsafe(`DROP FUNCTION "${run}f"() CASCADE`);
      }
      assert.equal(await entry(other), null, "added without an audit row");
      assert.ok(await entry(n.plain), "removed without an audit row");

      const mixed = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? add() : send("DELETE", path))));
      assert.ok(mixed.every((status) => [200, 201, 404, 409].includes(status)), String(mixed));
      const left = await prisma.dncEntry.count({ where: { phoneE164: n.plain } });
      assert.equal((await audits("dnc_added")) - (await audits("dnc_removed")), left, "audit rows and entries differ");
    } finally {
      server.close();
      server.closeAllConnections();
      await prisma.auditLog.deleteMany({ where: { actorId: id } });
      await prisma.platformUser.deleteMany({ where: { id } });
    }
  });

  let failed = 0;
  try {
    for (const org of [A, B]) {
      await prisma.organization.create({ data: { id: org, name: org, status: "ACTIVE" } });
      await prisma.campaign.create({ data: { id: campaignOf(org), organizationId: org, name: "check" } });
    }
    for (const [name, fn] of cases) {
      try {
        await fn();
        console.log(`  ok    ${name}`);
      } catch (err) {
        failed++;
        console.log(`  FAIL  ${name}\n${err.message.slice(0, 2_000)}`);
      }
      // A failed case must not leave an entry that blocks the next one.
      const orgs = { organizationId: { in: [A, B] } };
      await prisma.callSignal.deleteMany({ where: orgs });
      await prisma.callLog.deleteMany({ where: { lead: orgs } });
      await prisma.lead.deleteMany({ where: orgs });
      await prisma.blacklist.deleteMany({ where: orgs });
      await prisma.dNCEntry.deleteMany({ where: orgs });
      await prisma.dncEntry.deleteMany({ where: { phoneE164: { in: [...platformPhones] } } });
    }
  } finally {
    try {
      const orgs = { organizationId: { in: [A, B] } };
      await prisma.ghlSyncEvent.deleteMany({ where: orgs });
      await prisma.ghlConnection.deleteMany({ where: orgs });
      await prisma.outreachSequence.deleteMany({ where: orgs });
      await prisma.contact.deleteMany({ where: orgs });
      await prisma.campaign.deleteMany({ where: orgs });
      await prisma.organization.deleteMany({ where: { id: { in: [A, B] } } });
      // The reads of the fake vendor key by the spoken opt-outs.
      await prisma.keyAccessLog.deleteMany({ where: { service: "calling-service", fetchedAt: { gte: started } } });
    } finally {
      // No process.exit: the process must end by itself, or the parent kills it.
      await prisma.$disconnect();
    }
  }
  assert.equal(failed, 0, `${failed} of ${cases.length} cases failed`);
  console.log(`${PREFIX}: ${cases.length} cases verified`);
}

if (ROLE === "child") await child();
else parent();

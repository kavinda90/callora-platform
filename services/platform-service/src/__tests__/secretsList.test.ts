// CAL-075: the secrets list never returns any part of a vendor key.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

// No four characters of this appear in the catalog's own text.
const KEY = "QzXv7Kp2Wm9Rt4Yb8Nc3Jh6";
const PHONE_ID = "phone-number-id-42";

const h = vi.hoisted(() => {
  process.env.PLATFORM_JWT_SECRET = "platform-test-secret-platform-test-secret";
  return { isSuperAdmin: true, rows: [] as { key: string; valueEncrypted: string }[], writes: [] as unknown[], audits: [] as unknown[] };
});

vi.mock("@callora/shared", async () => {
  const prisma = {
    $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
    platformSecret: {
      findMany: async () => h.rows,
      upsert: async (a: unknown) => void h.writes.push(a),
      deleteMany: async (a: unknown) => void h.writes.push(a),
    },
    auditLog: { create: async (a: unknown) => void h.audits.push(a) },
    platformUser: { findUnique: async () => ({ id: "p1", email: "p@example.com", isSuperAdmin: h.isSuperAdmin }) },
  };
  return {
    ...(await vi.importActual<object>("@callora/shared")),
  prisma,
  encryptSecret: (v: string) => `enc:${v}`,
  decryptSecret: (v: string) => {
    if (!v.startsWith("enc:")) throw new Error(`cannot decrypt ${v}`);
    return v.slice(4);
  },
  clearSecretsCache: () => undefined,
  };
});

let server: Server;
let base: string;

beforeAll(async () => {
  const { default: router } = await import("../routes/secrets.js");
  const app = express();
  app.use(express.json());
  app.use("/secrets", router);
  await new Promise<void>((ok) => (server = app.listen(0, "127.0.0.1", ok)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/secrets`;
});
afterAll(() => new Promise((ok) => server.close(ok)));

beforeEach(() => {
  h.isSuperAdmin = true;
  h.writes = [];
  h.audits = [];
  h.rows = [
    { key: "STRIPE_SECRET_KEY", valueEncrypted: `enc:${KEY}` },
    { key: "VAPI_PHONE_NUMBER_ID", valueEncrypted: `enc:${PHONE_ID}` },
    { key: "GEMINI_API_KEY", valueEncrypted: "damaged-ciphertext" },
  ];
});

async function list() {
  const token = jwt.sign({ id: "p1", email: "p@example.com" }, process.env.PLATFORM_JWT_SECRET!);
  const res = await fetch(base, { headers: { authorization: `Bearer ${token}` } });
  const text = await res.text();
  const items = (JSON.parse(text) as { items: { key: string; isSet: boolean; preview: string | null }[] }).items;
  return { status: res.status, text, item: (key: string) => items.find((i) => i.key === key)! };
}

describe("GET /api/platform/secrets", () => {
  it.each([true, false])("returns no part of a key (super-admin: %s)", async (isSuperAdmin) => {
    h.isSuperAdmin = isSuperAdmin;
    const { status, text, item } = await list();
    expect(status).toBe(200);
    expect(item("STRIPE_SECRET_KEY")).toMatchObject({ isSet: true, preview: null });
    for (let i = 0; i + 4 <= KEY.length; i++) expect(text).not.toContain(KEY.slice(i, i + 4));
  });

  it("shows IDs and settings to super-admins only", async () => {
    expect((await list()).item("VAPI_PHONE_NUMBER_ID").preview).toBe(PHONE_ID);
    h.isSuperAdmin = false;
    const other = await list();
    expect(other.item("VAPI_PHONE_NUMBER_ID")).toMatchObject({ isSet: true, preview: null });
    expect(other.text).not.toContain(PHONE_ID);
  });

  it("reports a value that can't be decrypted, without its text", async () => {
    const { text, item } = await list();
    expect(item("GEMINI_API_KEY")).toMatchObject({ isSet: true, preview: "DECRYPT_ERROR" });
    expect(text).not.toContain("damaged-ciphertext");
  });

  it("marks a missing key as not set", async () => {
    expect((await list()).item("SMTP_PASS")).toMatchObject({ isSet: false, preview: null });
  });
});

async function change(method: "PUT" | "DELETE", key = "STRIPE_SECRET_KEY", value = KEY) {
  const token = jwt.sign({ id: "p1", email: "p@example.com" }, process.env.PLATFORM_JWT_SECRET!);
  const res = await fetch(`${base}/${key}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: method === "PUT" ? JSON.stringify({ value }) : undefined,
  });
  return { status: res.status, text: await res.text() };
}

describe.each(["PUT", "DELETE"] as const)("%s /api/platform/secrets/:key", (method) => {
  it("is refused for other platform users, and changes nothing", async () => {
    h.isSuperAdmin = false;
    expect((await change(method)).status).toBe(403);
    expect(h.writes).toEqual([]);
  });

  it("works for a super-admin and is audited, without the value in the answer or the audit row", async () => {
    const { status, text } = await change(method);
    expect(status).toBe(200);
    expect(h.writes).toHaveLength(1);
    expect(h.audits).toHaveLength(1);
    const visible = text + JSON.stringify(h.audits);
    for (let i = 0; i + 4 <= KEY.length; i++) expect(visible).not.toContain(KEY.slice(i, i + 4));
  });
});

describe("a badly pasted value (CAL-115)", () => {
  it.each([
    ["a line break in a key", "STRIPE_SECRET_KEY", "sk_live\nabc"],
    ["a space in a key", "GEMINI_API_KEY", "abc def"],
    ["a letter that no key has", "VAPI_PRIVATE_KEY", "abc\u200bdef"],
    ["a line break in a password", "SMTP_PASS", "abc\r\ndef"],
    ["a line break in a setting", "SMTP_FROM", "Callora\n<a@b.test>"],
    ["only spaces", "STRIPE_SECRET_KEY", "  "],
  ])("%s: refused, not stored, not repeated in the answer", async (_what, key, value) => {
    const { status, text } = await change("PUT", key, value);
    expect(status).toBe(400);
    expect(h.writes).toEqual([]);
    expect(text).not.toContain("abc");
  });

  it.each([
    ["STRIPE_SECRET_KEY", " sk_live_abc\n", "sk_live_abc"],
    ["SMTP_PASS", "abcd efgh ijkl", "abcd efgh ijkl"],
    ["SMTP_FROM", "Callora <a@b.test>", "Callora <a@b.test>"],
  ])("%s is stored without the space around it", async (key, value, stored) => {
    expect((await change("PUT", key, value)).status).toBe(200);
    expect(h.writes[0]).toMatchObject({ create: { valueEncrypted: `enc:${stored}` } });
  });
});

it("no credential is marked as clear text", async () => {
  const { SECRET_CATALOG } = await import("../lib/secretCatalog.js");
  const shown = SECRET_CATALOG.filter((m) => m.cleartext).map((m) => m.key);
  expect(shown.filter((k) => /KEY|SECRET|PASS|TOKEN|USER/.test(k))).toEqual([]);
  expect(shown).toHaveLength(15);
});

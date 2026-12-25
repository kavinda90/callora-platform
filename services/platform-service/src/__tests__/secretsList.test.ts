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
  return { isSuperAdmin: true, rows: [] as { key: string; valueEncrypted: string }[] };
});

vi.mock("@callora/shared", () => ({
  prisma: {
    platformSecret: { findMany: async () => h.rows },
    platformUser: { findUnique: async () => ({ id: "p1", email: "p@example.com", isSuperAdmin: h.isSuperAdmin }) },
  },
  encryptSecret: (v: string) => `enc:${v}`,
  decryptSecret: (v: string) => {
    if (!v.startsWith("enc:")) throw new Error(`cannot decrypt ${v}`);
    return v.slice(4);
  },
  clearSecretsCache: () => undefined,
}));

let server: Server;
let base: string;

beforeAll(async () => {
  const { default: router } = await import("../routes/secrets.js");
  const app = express();
  app.use("/secrets", router);
  await new Promise<void>((ok) => (server = app.listen(0, "127.0.0.1", ok)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/secrets`;
});
afterAll(() => new Promise((ok) => server.close(ok)));

beforeEach(() => {
  h.isSuperAdmin = true;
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

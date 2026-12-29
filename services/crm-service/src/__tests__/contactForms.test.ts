/** CAL-281 — adding, changing and deleting a contact. Real routes on a fake database. */
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import router from "../routes/contacts.js";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: "a", role: "MEMBER" };
    next();
  },
}));

type Row = Record<string, any>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  failOnce(model: string, op: string, error?: Error): void;
};
const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Row }> =>
  (await vi.importActual<any>("../../../../tests/_helpers/tenantDb")).call(router, method, path, body);
const contacts = () => db.rows("contact");
const failure = (code: string) => Object.assign(new Error("x"), { code });

beforeEach(() => {
  db.reset();
  db.seed("contact", { id: "b1", organizationId: "b", businessName: "Theirs", phone: "+14155550100" });
});

it("a new contact is stored with its country code, and without empty fields", async () => {
  const res = await call("POST", "/", { businessName: " Acme ", phone: "(415) 555-0100", email: "", address: " ", organizationId: "b" });
  expect(res.status).toBe(201);
  expect(contacts()).toHaveLength(2);
  expect(contacts()[1]).toMatchObject({ organizationId: "a", businessName: "Acme", phone: "+14155550100", email: null, address: null });
});

it.each([
  [{ phone: "+14155550100" }, "Enter a name."],
  [{ businessName: " ", phone: "+14155550100" }, "Enter a name."],
  [{ businessName: "Acme" }, "No phone number was entered."],
  [{ businessName: "Acme", phone: "hello" }, "This is not a phone number"],
  [{ businessName: "Acme", phone: "+14155550100", email: "nobody" }, "This is not an email address."],
  [{ businessName: "x".repeat(201), phone: "+14155550100" }, "Use at most 200 characters."],
])("refuses %j and says why", async (body, why) => {
  const res = await call("POST", "/", body);
  expect(res.status).toBe(400);
  expect(res.body.explanation).toContain(why);
  expect(contacts()).toHaveLength(1);
});

it.each(["4155550100", "+14155550100", "14155550100"])("a number the customer already has, stored as %s, is refused", async (phone) => {
  db.seed("contact", { id: "a1", organizationId: "a", businessName: "Old", phone });
  const res = await call("POST", "/", { businessName: "New", phone: "415-555-0100" });
  expect([res.status, res.body.error]).toEqual([409, "contact_exists"]);
  expect(contacts()).toHaveLength(2);
});

it("the later of two requests with the same number is refused too", async () => {
  db.failOnce("contact", "create", failure("P2002"));
  expect((await call("POST", "/", { businessName: "New", phone: "4155550100" })).status).toBe(409);
});

it("changes what was sent, clears what was emptied, and never the number", async () => {
  db.seed("contact", { id: "a1", organizationId: "a", businessName: "Old", phone: "+14155550101", email: "a@example.test", address: "Here" });
  expect((await call("PATCH", "/a1", { businessName: "New", email: "", phone: "+14155550199" })).status).toBe(200);
  expect(contacts()[1]).toMatchObject({ businessName: "New", email: null, address: "Here", phone: "+14155550101" });
  expect((await call("PATCH", "/a1", { businessName: "" })).status).toBe(400);
  expect((await call("PATCH", "/b1", { businessName: "New" })).status).toBe(404);
  expect(contacts()[0].businessName).toBe("Theirs");
});

it("deletes its own contact only, and says why one with deals can't go", async () => {
  db.seed("contact", { id: "a1", organizationId: "a", businessName: "Old", phone: "+14155550101" });
  expect((await call("DELETE", "/b1")).status).toBe(404);
  db.failOnce("contact", "deleteMany", failure("P2003"));
  const refused = await call("DELETE", "/a1");
  expect([refused.status, refused.body.error]).toEqual([409, "contact_has_deals"]);
  expect(contacts()).toHaveLength(2);
  expect((await call("DELETE", "/a1")).status).toBe(200);
  expect(contacts().map((c) => c.id)).toEqual(["b1"]);
});

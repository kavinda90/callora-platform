// CAL-063: a list shows every row once, page by page, and a cursor tells nothing
// about rows that aren't the caller's.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { pageLimit, pageQuery, readPage } from "../shared/src/page";
import { createFakeDb } from "./_helpers/fake-org-db";

const db = createFakeDb();
const model = (db as any).dNCEntry;
const AT = new Date("2026-12-01T10:00:00Z");
const scope = { organizationId: "a" };

async function all(limit: number, more: object = {}): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page: { items: { id: string }[]; nextCursor: string | null } = await readPage(model, { scope, cursor, limit, ...more });
    ids.push(...page.items.map((r) => r.id));
    cursor = page.nextCursor;
  } while (cursor && ids.length < 100);
  return ids;
}

beforeEach(() => {
  db.reset();
  // Shuffled ids, three to a millisecond.
  for (const n of [4, 1, 7, 3, 9, 2, 8, 5, 6]) {
    db.seed("dNCEntry", { id: `r${n}`, organizationId: "a", source: n % 2 ? "odd" : "even", createdAt: new Date(+AT + Math.floor((n - 1) / 3)) });
  }
  db.seed("dNCEntry", { id: "b1", organizationId: "b", source: "odd", createdAt: AT });
});

const NEWEST_FIRST = ["r9", "r8", "r7", "r6", "r5", "r4", "r3", "r2", "r1"];

describe("readPage", () => {
  it.each([1, 2, 3, 4, 8, 9, 50])("%i a page: each of the caller's rows once, newest first", async (limit) => {
    expect(await all(limit)).toEqual(NEWEST_FIRST);
  });

  it("with a filter, and by another date", async () => {
    expect(await all(2, { filter: { source: "even" } })).toEqual(["r8", "r6", "r4", "r2"]);
    for (const r of db.rows("dNCEntry")) await model.update({ where: { id: r.id }, data: { seenAt: new Date(+AT - +r.createdAt) } });
    expect(await all(2, { by: "seenAt" })).toEqual(["r3", "r2", "r1", "r6", "r5", "r4", "r9", "r8", "r7"]);
  });

  it("goes on after a row that no longer matches the filter", async () => {
    const first = await readPage(model, { scope, filter: { source: "even" }, limit: 2 });
    await model.update({ where: { id: first.nextCursor }, data: { source: "odd" } });
    const next = await readPage(model, { scope, filter: { source: "even" }, cursor: first.nextCursor, limit: 2 });
    expect(next.items.map((r) => r.id)).toEqual(["r4", "r2"]);
  });

  it("answers another customer's id as it answers an unknown one", async () => {
    const answers = await Promise.all(["b1", "nobody"].map((cursor) => readPage(model, { scope, cursor, limit: 3 })));
    expect(answers).toEqual([{ items: [], nextCursor: null }, { items: [], nextCursor: null }]);
  });

  it.each([undefined, null])("refuses a scope of %s, which could mean everyone's rows", async (organizationId) => {
    await expect(readPage(model, { scope: { organizationId }, limit: 3 })).rejects.toThrow("incomplete scope");
  });
});

it.each([[undefined, 50], ["", 50], ["abc", 50], ["0", 50], ["-3", 1], ["2.7", 2], ["0.5", 50], ["1e9", 200], [["5", "6"], 50], ["20", 20]])(
  "a limit of %s gives %i",
  (value, limit) => expect(pageLimit(value)).toBe(limit),
);

it("a cursor given twice or as an object is ignored", () => {
  for (const cursor of [["a", "b"], { not: "x" }, undefined]) expect(pageQuery({ cursor }).cursor).toBeNull();
});

it("every list that takes a cursor uses readPage", () => {
  const root = resolve(__dirname, "../services");
  const found: string[] = [];
  for (const service of readdirSync(root)) {
    const src = join(root, service, "src");
    for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts") || file.includes("__tests__")) continue;
      if (/cursor: \{ id|skip: 1\b/.test(readFileSync(join(src, file), "utf8"))) found.push(`${service}/${file}`);
    }
  }
  // Workers read their own rows in order of id, with no request behind them.
  expect(found.filter((f) => f.includes("/routes/"))).toEqual([]);
});

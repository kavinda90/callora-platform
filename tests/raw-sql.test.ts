/**
 * CAL-004 — guard: SQL in the app takes values only as parameters. Use the tagged
 * `$queryRaw` and `$executeRaw`; what stands in `${}` there never becomes SQL text.
 */
import { expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ROOT, sourceFiles } from "./_helpers/crash-guard";

const UNSAFE = /\$(?:query|execute)RawUnsafe|\bPrisma\s*\??\.\s*raw\b|\braw\b[^{}]*\}\s*=\s*Prisma\b|\bPrisma\s+as\b/;

const shared = readdirSync(join(ROOT, "shared/src"), { recursive: true })
  .map((file) => join(ROOT, "shared/src", String(file)))
  .filter((file) => file.endsWith(".ts") && !file.includes("/generated/") && !file.includes("__tests__"));
const files = [...sourceFiles(), ...shared];

it("no source file builds SQL from text", () => {
  expect(files.length).toBeGreaterThan(200);
  expect(shared.length).toBeGreaterThan(10);
  expect(files.filter((file) => UNSAFE.test(readFileSync(file, "utf8"))).map((file) => relative(ROOT, file))).toEqual([]);
});

it.each(["await tx.$executeRawUnsafe(sql)", "prisma.$queryRawUnsafe<Row[]>(sql)", "Prisma.raw(name)", "const { raw, sql } = Prisma", "const { raw: r } = Prisma", "Prisma\n  .raw(name)", "import { Prisma as P }"])("finds %s", (code) =>
  expect(code).toMatch(UNSAFE),
);

// CAL-310: without the generated client in shared/dist, every query is `any` and a
// misspelt field passes the build. Then the type check fails here: nothing to expect.
import { expect, it } from "vitest";
import { prisma } from "@callora/shared";

export const misspelt = () => [
  // @ts-expect-error no such model
  prisma.notAModel,
  // @ts-expect-error no such field
  prisma.task.findFirst({ where: { organisationId: "a" } }),
];

it("is checked by the compiler", () => expect(misspelt).toBeTypeOf("function"));

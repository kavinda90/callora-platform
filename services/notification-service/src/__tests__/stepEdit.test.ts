/** CAL-241 — the text of a saved step can be changed while its sequence isn't running. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user: unknown }).user = { userId: "u", organizationId: "a", role: "ADMIN" };
    next();
  },
}));

import { prisma } from "@callora/shared";
import coldRouter from "../routes/coldEmailSequences.js";
import outreachRouter from "../routes/outreachSequences.js";

type Row = Record<string, unknown>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, row: Row): void;
  row(model: string, id: string): Row | undefined;
  rows(model: string): Row[];
};
const app = express().use(express.json()).use("/cold", coldRouter).use("/outreach", outreachRouter);

async function patch(path: string, body: Row): Promise<{ status: number; body: Row }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
    const res = await fetch(url, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Row };
  } finally {
    server.close();
  }
}

const EDIT = { waitDays: 2, subjectTemplate: "New subject", bodyTemplate: "<p>PRIVATE TEXT</p>", useAiOpener: false };

describe.each([
  ["cold", "coldSequence", "coldSequenceStep", "COLD_STEP_UPDATE"],
  ["outreach", "outreachSequence", "outreachStep", "OUTREACH_STEP_UPDATE"],
])("%s step", (path, sequence, step, action) => {
  const seed = (status: string) => {
    db.reset();
    db.seed(sequence, { id: "s", organizationId: "a", status, deletedAt: null });
    db.seed(step, { id: "st", sequenceId: "s", order: 1, kind: "EMAIL", waitDays: 3, subjectTemplate: "Old", bodyTemplate: "old" });
  };

  it.each(["DRAFT", "PAUSED"])("%s: changed, and the audit log says which fields, not the text", async (status) => {
    seed(status);
    const res = await patch(`/${path}/s/steps/st`, EDIT);
    expect(res).toMatchObject({ status: 200, body: { id: "st", order: 1, ...EDIT } });
    const audit = db.rows("auditLog");
    expect(audit).toMatchObject([{ action, entityId: "st", metadata: { diff: { sequenceId: "s", changed: Object.keys(EDIT) } } }]);
    expect(JSON.stringify(audit)).not.toContain("PRIVATE");
  });

  it.each(["RUNNING", "COMPLETED"])("%s: refused with the reason, nothing changed", async (status) => {
    seed(status);
    const res = await patch(`/${path}/s/steps/st`, EDIT);
    expect(res).toMatchObject({ status: 409, body: { error: "sequence_locked", explanation: expect.stringContaining("Pause the sequence first") } });
    expect(db.row(step, "st")).toMatchObject({ subjectTemplate: "Old", waitDays: 3 });
    expect(db.rows("auditLog")).toEqual([]);
  });

  it("an unknown step: 404 and no audit row", async () => {
    seed("DRAFT");
    expect((await patch(`/${path}/s/steps/other`, EDIT)).status).toBe(404);
    expect(db.rows("auditLog")).toEqual([]);
  });
});

/**
 * CAL-124: tenant webhooks of a blocked organisation aren't delivered. Real
 * worker and real `isOrgBlocked`, fake database and network.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

type Row = Record<string, unknown>;
interface Db {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  row(model: string, id: string): Row | undefined;
  failOnce(model: string, op: string): void;
}
type Helper = { fakeOrgDb: () => Db };

const { request } = vi.hoisted(() => ({ request: vi.fn(async () => ({ status: 200, text: "ok" })) }));
vi.mock("../lib/publicPost.js", async () => ({
  ...(await vi.importActual<object>("../lib/publicPost.js")),
  postPublic: request,
}));

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<Helper>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<Helper>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  isOrgBlocked: (await vi.importActual<Row>("../../../../shared/src/quota/index")).isOrgBlocked,
}));

import { prisma } from "@callora/shared";
import { webhookDeliveryWorker } from "../workers/webhookDeliveryWorker.js";

const db = prisma as unknown as Db;
const deliver = () => webhookDeliveryWorker({ data: { deliveryId: "d" }, opts: { attempts: 4 } } as never);

function seed(status: string, gdprDeletedAt: Date | null = null) {
  db.seed("organization", { id: "org", status, gdprDeletedAt });
  db.seed("tenantWebhook", { id: "w", organizationId: "org", url: "https://hook.test", secret: "s", active: true });
  db.seed("webhookDelivery", { id: "d", webhookId: "w", organizationId: "org", event: "DEAL_WON", payload: {}, status: "PENDING", attempts: 0 });
}

beforeEach(() => {
  db.reset();
  request.mockClear();
});

describe("webhook delivery", () => {
  it.each([["PAST_DUE"], ["SUSPENDED"], ["CANCELED"], ["ACTIVE", new Date()]])(
    "%s (deleted: %s): no request, and FAILED with the reason",
    async (status, deleted?: Date) => {
      seed(status, deleted);
      await expect(deliver()).resolves.toEqual({ status: "FAILED" });
      expect(request).not.toHaveBeenCalled();
      expect(db.row("webhookDelivery", "d")).toMatchObject({ status: "FAILED", responseBody: "organisation blocked", attempts: 0 });
    }
  );

  it.each(["ACTIVE", "TRIAL", "PAUSED_NO_CREDIT"])("control, %s: delivered", async (status) => {
    seed(status);
    await expect(deliver()).resolves.toMatchObject({ status: "SUCCESS" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("no request if the status can't be read; the queue tries again", async () => {
    seed("ACTIVE");
    db.failOnce("organization", "findMany");
    await expect(deliver()).rejects.toThrow("database unavailable");
    expect(request).not.toHaveBeenCalled();
    expect(db.row("webhookDelivery", "d")!.status).toBe("PENDING");
  });
});

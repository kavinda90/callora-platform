/** CAL-121 — a deleted customer's calls at Vapi. The real vapiClient on a fake database. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ del: vi.fn(), breakers: [] as object[] }));
vi.mock("@callora/shared", async () => {
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    logger,
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
    setCircuitBreakerState: () => undefined,
  };
});
vi.mock("../lib/circuitBreaker.js", async () => {
  const real = await vi.importActual<typeof import("../lib/circuitBreaker")>("../lib/circuitBreaker");
  return {
    ...real,
    CircuitBreaker: class extends real.CircuitBreaker {
      constructor(...args: ConstructorParameters<typeof real.CircuitBreaker>) {
        super(...args);
        h.breakers.push(this);
      }
    },
  };
});
vi.mock("axios", () => ({ default: { delete: h.del, get: vi.fn(), post: vi.fn() } }));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "test-key" }));

import { prisma } from "@callora/shared";
import { eraseCallsAtVapi } from "../services/deletedCalls.js";

const db = prisma as any;
const HOUR = 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const answers = (status: number) => Object.assign(new Error("x"), { response: { status } });
const asked = () => h.del.mock.calls.map(([url]) => String(url).split("/").pop());
const idAtVapi = (id: string) => db.row("callLog", id).vapiCallId;
const call = (id: string, more = {}, org = "gone") =>
  db.seed("callLog", {
    id, vapiCallId: `vapi-${id}`, leadId: `lead-${org}`, status: "COMPLETED", duration: 46,
    transcript: "[REDACTED]", createdAt: ago(5 * HOUR), deletedAt: null, ...more,
  });

beforeEach(() => {
  db.reset();
  for (const b of h.breakers) Object.assign(b, { state: "CLOSED", failures: 0, nextAttempt: 0 });
  h.del.mockReset().mockResolvedValue({ data: { status: "ended" } });
  for (const [org, gdprDeletedAt] of [["gone", ago(HOUR)], ["kept", null]] as const) {
    db.seed("organization", { id: org, gdprDeletedAt });
    db.seed("lead", { id: `lead-${org}`, organizationId: org, deletedAt: null });
  }
});

describe("eraseCallsAtVapi", () => {
  it("deletes each call once, and keeps its time, length and outcome here", async () => {
    call("a");
    call("b");
    expect(await eraseCallsAtVapi()).toEqual({ erased: 2 });
    expect(asked()).toEqual(["vapi-a", "vapi-b"]);
    expect(db.row("callLog", "a")).toMatchObject({ vapiCallId: null, duration: 46, status: "COMPLETED" });
    expect(await eraseCallsAtVapi()).toEqual({ erased: 0 });
    expect(h.del).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["another customer's", {}, "kept"],
    ["not erased here yet: the deletion can still be called off", { transcript: "User: hi" }, "gone"],
    ["a practice call", { vapiCallId: "sandbox_1" }, "gone"],
    ["perhaps still going on", { createdAt: ago(HOUR / 2) }, "gone"],
    ["still without its result", { status: "IN_PROGRESS" }, "gone"],
  ])("leaves a call that is %s", async (_what, more, org) => {
    call("a", more, org);
    expect(await eraseCallsAtVapi()).toEqual({ erased: 0 });
    expect(h.del).not.toHaveBeenCalled();
  });

  it("one that never got its result goes after two days", async () => {
    call("a", { status: "UNKNOWN", createdAt: ago(49 * HOUR) });
    expect(await eraseCallsAtVapi()).toEqual({ erased: 1 });
  });

  it("one that Vapi no longer has counts as deleted", async () => {
    h.del.mockRejectedValue(answers(404));
    call("a");
    expect(await eraseCallsAtVapi()).toEqual({ erased: 1 });
    expect(idAtVapi("a")).toBeNull();
  });

  it("Vapi down: stops, and the next run goes on", async () => {
    h.del.mockRejectedValueOnce(answers(503));
    call("a");
    call("b");
    await expect(eraseCallsAtVapi()).rejects.toThrow();
    expect(h.del).toHaveBeenCalledTimes(1);
    expect(idAtVapi("a")).toBe("vapi-a");
    expect(await eraseCallsAtVapi()).toEqual({ erased: 2 });
  });

  it.each([
    ["an answer about this call", () => h.del.mockRejectedValueOnce(answers(400))],
    ["Vapi's own failure to delete it", () => h.del.mockResolvedValueOnce({ data: { status: "deletion-failed" } })],
  ])("%s: the others go on, the job fails and the call is asked for again", async (_what, refuse) => {
    refuse();
    call("a");
    call("b");
    await expect(eraseCallsAtVapi()).rejects.toThrow("1 of 2");
    expect(idAtVapi("a")).toBe("vapi-a");
    expect(idAtVapi("b")).toBeNull();
    expect(await eraseCallsAtVapi()).toEqual({ erased: 1 });
  });
});

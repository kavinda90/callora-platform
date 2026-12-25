/** CAL-165 — what a call's result does to an outreach recipient. */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { prisma } from "@callora/shared";

vi.mock("@callora/shared", async () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));

type Row = Record<string, any>;
const db = prisma as unknown as { reset(): void; seed(m: string, ...r: Row[]): void; row(m: string, id: string): Row };
let server: Server;
beforeAll(async () => {
  const { default: router } = await import("../routes/outreachInternal.js");
  const app = express();
  app.use(express.json(), router);
  await new Promise<void>((ok) => (server = app.listen(0, "127.0.0.1", ok)));
});
afterAll(() => new Promise((ok) => server.close(ok)));

const NEXT = new Date("2027-01-05T10:00:00Z");
function seed(status = "ACTIVE", stopOnCallBooked = true) {
  db.reset();
  db.seed("outreachSequence", { id: "s1", stopOnCallBooked, totalBooked: 0 });
  db.seed("outreachRecipient", { id: "r1", sequenceId: "s1", status, nextActionAt: NEXT, lastCallLogId: null });
}
beforeEach(() => seed());
const send = async (disposition: string) =>
  (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/call-result`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ outreachRecipientId: "r1", callLogId: "c1", disposition }),
  })).status;
const recipient = () => db.row("outreachRecipient", "r1");
const booked = () => db.row("outreachSequence", "s1").totalBooked;

it.each([
  ["BOOKED", "BOOKED", 1],
  ["INTERESTED", "STOPPED", 0],
  ["NOT_INTERESTED", "STOPPED", 0],
])("%s: %s, %i booked, no later step", async (disposition, status, count) => {
  expect(await send(disposition)).toBe(200);
  expect(recipient()).toMatchObject({ status, nextActionAt: null, lastCallLogId: "c1" });
  expect(booked()).toBe(count);
});

it.each(["NO_ANSWER", "FAILED", "OTHER"])("%s: the sequence goes on", async (disposition) => {
  expect(await send(disposition)).toBe(200);
  expect(recipient()).toMatchObject({ status: "ACTIVE", nextActionAt: NEXT, lastCallLogId: "c1" });
  expect(booked()).toBe(0);
});

it("a report that comes twice counts one booking", async () => {
  await send("BOOKED");
  await send("BOOKED");
  expect(booked()).toBe(1);
});

it.each(["UNSUBSCRIBED", "REPLIED", "BOUNCED"])("%s stays", async (status) => {
  for (const disposition of ["BOOKED", "INTERESTED", "NOT_INTERESTED"]) {
    seed(status);
    await send(disposition);
    expect(recipient().status).toBe(status);
    expect(booked()).toBe(0);
  }
});

it("a sequence that doesn't stop on a booking goes on, except after a refusal", async () => {
  for (const [disposition, status] of [["BOOKED", "ACTIVE"], ["INTERESTED", "ACTIVE"], ["NOT_INTERESTED", "STOPPED"]]) {
    seed("ACTIVE", false);
    await send(disposition);
    expect(recipient().status).toBe(status);
  }
});

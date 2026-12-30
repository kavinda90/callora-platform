/** CAL-278 — which changes to the call configuration leave a row, and what is in it. */
import express from "express";
import type { AddressInfo } from "node:net";
import { beforeEach, expect, it, vi } from "vitest";
import { auditChanges } from "../lib/auditChanges.js";

const h = vi.hoisted(() => ({ audit: vi.fn(async (..._args: unknown[]) => undefined) }));
vi.mock("../lib/audit.js", () => ({ writeAuditLog: h.audit }));

const SCRIPT = "a secret script";
async function send(method: string, path: string, status = 200) {
  const app = express().use(express.json()).use(auditChanges);
  app.use((_req, res) => void (method === "DELETE" ? res.status(status).end() : res.status(status).json({ id: "new" })));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((done) => server.once("listening", () => done()));
  await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
    method, headers: { "content-type": "application/json" }, ...(method !== "GET" && { body: JSON.stringify({ body: SCRIPT }) }),
  }).then((r) => r.text());
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  return h.audit.mock.calls.map((args) => args.slice(1));
}
beforeEach(() => void h.audit.mockClear());

it.each<[string, string, unknown[]]>([
  ["POST", "/prompts", ["CALL_CONFIG_CREATE", "PromptVariant", "new", undefined]],
  ["PATCH", "/prompts/p1", ["CALL_CONFIG_UPDATE", "PromptVariant", "p1", { fields: ["body"] }]],
  ["PATCH", "/Prompts/p1", ["CALL_CONFIG_UPDATE", "PromptVariant", "p1", { fields: ["body"] }]],
  ["DELETE", "/escalation/e1", ["CALL_CONFIG_DELETE", "EscalationRoute", "e1", undefined]],
  ["DELETE", "/calendar/connections/c1", ["CALL_CONFIG_DELETE", "CalendarConnection", "c1", undefined]],
  ["POST", "/local-presence/n1/release-quarantine", ["CALL_CONFIG_RELEASE_QUARANTINE", "LocalPresenceNumber", "n1", undefined]],
])("%s %s", async (method, path, row) => {
  const rows = await send(method, path);
  expect(rows).toEqual([row]);
  expect(JSON.stringify(rows)).not.toContain(SCRIPT);
});

it("the caller hangs up before the answer: the change is made, so there is a row", async () => {
  let arrived!: () => void;
  let answer!: () => void;
  const started = new Promise<void>((done) => (arrived = done));
  const app = express().use(express.json()).use(auditChanges);
  app.use((req, res) => {
    req.socket.once("close", () => answer());
    void new Promise<void>((done) => (answer = done)).then(() => res.status(204).end());
    arrived();
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((done) => server.once("listening", () => done()));
  const caller = new AbortController();
  const asked = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/prompts/p1`, { method: "DELETE", signal: caller.signal }).catch(() => null);
  await started;
  caller.abort();
  await asked;
  await vi.waitFor(() => expect(h.audit).toHaveBeenCalledTimes(1));
  await new Promise((done) => server.close(done));
});

it.each([
  ["GET", "/prompts", 200], ["POST", "/prompts", 400], ["PATCH", "/prompts/p1", 404], ["POST", "/prompts", 500],
  ["POST", "/calendar/connect", 200], ["POST", "/shadow-runs", 202], ["POST", "/ai-opt-outs/l/undo", 200], ["POST", "/constructor", 200],
])("no row: %s %s answered %i", async (method, path, status) => {
  expect(await send(method, path, status)).toEqual([]);
});

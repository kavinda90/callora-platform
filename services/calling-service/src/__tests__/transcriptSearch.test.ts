/**
 * D-016, CAL-174 part 6: transcript index and search are off for launch. Nothing
 * is embedded or stored, the assistant isn't offered the tool, and the routes say so.
 */
import { it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";

vi.mock("@callora/shared", async () => (await import("./helpers/closedOrg")).sharedMock());
vi.mock("../../../../shared/src/prisma/index.ts", async () => {
  const { db } = await import("./helpers/closedOrg");
  return { default: db.prisma, prisma: db.prisma };
});
vi.mock("axios", async () => ({ default: (await import("./helpers/closedOrg")).axiosMock }));
vi.mock("@google/generative-ai", async () => (await import("./helpers/closedOrg")).geminiMock());
vi.mock("../config.js", () => ({ getServiceSecret: async () => "test-key" }));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: vi.fn() }, redisConnection: {} }));
vi.mock("../middleware/requireAuth.js", async (original) => ({
  ...(await original<object>()),
  authenticate: (req: express.Request, _res: unknown, next: () => void) => {
    Object.assign(req, { user: { organizationId: "org-a" } });
    next();
  },
}));

import { db, vendor, ORG, resetWorld, serve } from "./helpers/closedOrg";
import callConfigRouter from "../routes/callConfig.js";
import { TRANSCRIPT_SEARCH_ENABLED } from "../lib/transcriptSearch.js";
import { findSimilarChunks, indexCallTranscript, searchTranscripts } from "../services/transcriptRag.js";
import { handleFindSimilarCalls, VAPI_TOOLS } from "../services/callTools.js";

let app: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  app = await serve((a) => a.use("/api/call-config", callConfigRouter));
});
afterAll(() => app.close());
beforeEach(() => {
  resetWorld();
  db.seed("callLog", { id: "cl-1", vapiCallId: "call-1", leadId: "lead-1", status: "COMPLETED", transcript: "words ".repeat(500) });
});

it("is off: see lib/transcriptSearch.ts before changing this", () => {
  expect(TRANSCRIPT_SEARCH_ENABLED).toBe(false);
});

it("embeds and stores nothing, also when asked to again", async () => {
  await expect(indexCallTranscript("cl-1")).resolves.toEqual({ chunks: 0 });
  await expect(indexCallTranscript("cl-1", { again: true })).resolves.toEqual({ chunks: 0 });
  await expect(searchTranscripts({ organizationId: ORG, query: "pricing" })).resolves.toEqual([]);
  await expect(findSimilarChunks({ organizationId: ORG, query: "pricing" })).resolves.toEqual([]);
  expect(vendor).toEqual([]);
  expect(db.writes).toEqual([]);
});

it("the assistant isn't offered the tool, and an older assistant gets an empty answer", async () => {
  expect(VAPI_TOOLS.map((t) => t.function.name)).not.toContain("find_similar_calls");
  expect(VAPI_TOOLS).toHaveLength(6);
  await expect(handleFindSimilarCalls("call-1", { query: "pricing" })).resolves.toEqual({
    snippets: [],
    explanation: "Search unavailable.",
  });
  expect(vendor).toEqual([]);
});

it.each([
  ["GET", "/transcript-search?q=pricing"],
  ["POST", "/transcript-search/reindex/cl-1"],
])("%s %s: 409 with a message", async (method, path) => {
  const res = method === "GET" ? await app.get(`/api/call-config${path}`) : await app.post(`/api/call-config${path}`, {});
  expect(res.status).toBe(409);
  expect(res.body).toMatchObject({ error: "transcript_search_unavailable" });
  expect(vendor).toEqual([]);
});

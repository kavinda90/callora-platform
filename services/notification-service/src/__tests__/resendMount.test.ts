/**
 * CAL-027 — both Resend webhooks need the raw body, so they must be mounted before
 * any JSON parser: in createApp(), and in a bundle that calls mountResendWebhooks()
 * first. The real config.ts is used, so this also covers the secret allow-list.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express, { type Express } from "express";
import { fakeDb } from "./helpers/fakePrisma.js";
import { deliver, svixHeaders, toSecret, EMAIL_KEY, INBOUND_KEY } from "./helpers/svix.js";
import { createApp, mountResendWebhooks } from "../app.js";

vi.mock("@callora/shared", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  prisma: (await import("./helpers/fakePrisma.js")).fakeDb.client,
  wireObservabilityFront: () => () => undefined,
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../lib/queue.js", () => ({
  coldReplyQueue: { add: vi.fn(async () => undefined) },
  tenantWebhookQueue: { add: vi.fn() },
  emailCampaignQueue: { add: vi.fn() },
  emailAutomationQueue: { add: vi.fn() },
  coldSequenceTickQueue: { add: vi.fn() },
  coldSendQueue: { add: vi.fn() },
  outreachTickQueue: { add: vi.fn() },
  coldWarmupQueue: { add: vi.fn() },
  redisConnection: {},
}));

const saved = { ...process.env };
beforeEach(() => {
  fakeDb.reset();
  process.env.RESEND_WEBHOOK_SECRET = toSecret(EMAIL_KEY);
  process.env.RESEND_INBOUND_SECRET = toSecret(INBOUND_KEY);
});
afterEach(() => {
  process.env = { ...saved };
});

/** The order the io bundle will use once follow-up F1 lands. */
function bundleStyleApp(): Express {
  const app = express();
  mountResendWebhooks(app);
  app.use(express.json());
  return app;
}

// Spacing and a trailing newline are lost if the body is parsed and re-serialised.
const body = (type: string) => `{ "type": "${type}",  "data": { "to": ["a@b.test"], "from": "a@b.test" } }\n`;

describe.each([
  ["createApp()", createApp],
  ["mountResendWebhooks() followed by express.json()", bundleStyleApp],
])("%s", (_label, build) => {
  it.each([
    ["/api/email/webhook/resend", EMAIL_KEY, "email.delivered", "email:msg_mount"],
    ["/api/cold-email/inbound/resend", INBOUND_KEY, "email.received", "inbound:msg_mount"],
  ])("verifies a signed delivery on %s", async (path, key, type, eventId) => {
    const raw = body(type);
    const res = await deliver(build(), path, raw, svixHeaders(raw, { key, id: "msg_mount" }));

    expect(res.status).toBe(200);
    expect(fakeDb.rows("resendWebhookEvent")).toEqual([
      expect.objectContaining({ id: eventId, processedAt: expect.any(Date) }),
    ]);
  });
});

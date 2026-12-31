/**
 * Callora compact deploy — `edge` bundle.
 *
 * Single Node process exposing port 4000 to the public internet:
 *   - api-gateway: rate limiting, CORS, helmet, JWT validation, proxies to
 *                  the `core` and `io` bundles for tenant routes.
 *   - auth-service: mounted in-process at /api/auth (no proxy hop).
 *   - platform-service: mounted in-process at /api/platform.
 *
 * Stripe webhook (/api/billing/webhook) is proxied to the io bundle
 * BEFORE express.json() so the raw body survives signature verification.
 */
import "dotenv/config";

import express, { type Request, type RequestHandler } from "express";
import cors from "cors";
import helmet from "helmet";
import { rateLimit, ipKeyGenerator, MemoryStore } from "express-rate-limit";
import {
  createProxyMiddleware,
  fixRequestBody,
  type Options,
} from "http-proxy-middleware";
import {
  logger,
  registry,
  requestIdMiddleware,
  httpMetricsMiddleware,
  PROM_CONTENT_TYPE,
  guardApp,
  closeWithUpstream,
  plainProxyError,
  requireInternalToken,
  requireSigningSecrets,
  warnWeakPepper,
} from "@callora/shared";

// In-process service apps (no HTTP hop).
import { createApp as createAuthApp } from "@callora/auth-service/dist/app.js";
import {
  developerKeysRouter,
  meRouter,
  auditLogRouter,
} from "@callora/auth-service/dist/app.js";
import { createApp as createPlatformApp } from "@callora/platform-service/dist/app.js";
// Tenant JWT validation middleware — reused from api-gateway.
import tenantAuth, { rateLimitUser } from "@callora/api-gateway/dist/middleware/tenantAuth.js";

const app = express();
const SERVICE = "callora-edge";
const PORT = Number(process.env.PORT) || 4000;
// CAL-067: before any route; finishGuard() goes after the last one.
const finishGuard = guardApp(app, SERVICE);

app.set("trust proxy", 1);
app.use(requestIdMiddleware as unknown as RequestHandler);
app.use(httpMetricsMiddleware as unknown as RequestHandler);
app.get("/metrics", async (_req, res) => {
  res.setHeader("Content-Type", PROM_CONTENT_TYPE);
  res.send(await registry.metrics());
});
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);

// ---- Downstream bundle URLs (compact topology) ---------------------------
const CORE_URL = process.env.CORE_BUNDLE_URL || "http://core:4002";
const IO_URL = process.env.IO_BUNDLE_URL || "http://io:4004";

// ---- Rate limits ---------------------------------------------------------
// `req.ip` is the last X-Forwarded-For entry (`trust proxy: 1` above). Caddy sets
// it to the visitor's address, and the frontend passes that on when it signs
// people in or up (`frontend/src/lib/clientIp.ts`, CAL-145). A private address is
// a request that the frontend made for itself: it is not limited, or all
// customers would share one allowance. The logins also count wrong passwords per
// account, from any address (CAL-154, `shared/src/auth/loginGuard.ts`).
const isPrivateIp = (ip: string | undefined): boolean => {
  if (!ip) return false;
  const v = ip.replace(/^::ffff:/, "");
  return (
    v.startsWith("10.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(v) ||
    v.startsWith("192.168.") ||
    v === "127.0.0.1" ||
    v === "::1"
  );
};
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 200,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: (req) => isPrivateIp(req.ip),
  message: { error: "Too many auth attempts. Try again in 15 minutes." },
});
// Requests that make us email someone (CAL-145). A sign-up that was refused gives
// its place back: it sent nothing, and a mistyped password must not lock a new
// customer out. Not `skipFailedRequests`: that also gives it back when the visitor
// hangs up, after which the account is still created.
const signupStore = new MemoryStore();
const signupKey = (req: Request) => ipKeyGenerator(req.ip ?? "");
const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: Number(process.env.SIGNUP_IP_LIMIT) || 10,
  store: signupStore,
  keyGenerator: signupKey,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: (req) => isPrivateIp(req.ip),
  message: { error: "Too many sign-ups.", message: "Too many sign-ups from your network. Try again in an hour." },
});
const giveBackRefusedSignup: RequestHandler = (req, res, next) => {
  const key = signupKey(req);
  res.on("finish", () => {
    if (res.statusCode >= 400 && !isPrivateIp(req.ip)) void signupStore.decrement(key);
  });
  next();
};
const accountEmailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: Number(process.env.FORGOT_IP_LIMIT) || 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: (req) => isPrivateIp(req.ip),
  message: { error: "Too many requests.", message: "Too many requests from your network. Try again in an hour." },
});
// Everything that has no limit of its own, such as unreadable JSON and unknown
// paths (CAL-094). Loose, because an office shares one address.
const addressLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 1200,
  // The other limits tell the client what it has left.
  standardHeaders: false,
  legacyHeaders: false,
  skip: (req) => isPrivateIp(req.ip),
  message: { error: "Rate limit exceeded." },
});
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  // Per signed-in user; by IP for anyone else.
  keyGenerator: (req) => rateLimitUser(req) ?? ipKeyGenerator(req.ip ?? ""),
  message: { error: "Rate limit exceeded." },
});
// Vapi reports every turn of every customer's calls from a few addresses, and a
// refused one can be an opt-out. This only stops a flood (CAL-088).
const vapiWebhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 6000,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Rate limit exceeded." },
});
// An unsubscribe must never be refused (CASL, CAN-SPAM). Mail providers send opens,
// clicks and unsubscribes of many people from a few addresses, so it shares no limit
// with them. This only stops a flood (CAL-206).
const unsubscribeLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 6000,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Rate limit exceeded." },
});
const platformLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
});

// ---- CORS ----------------------------------------------------------------
const TENANT_APP_ORIGIN =
  process.env.TENANT_APP_ORIGIN || "http://localhost:3000";
const ADMIN_APP_ORIGIN =
  process.env.ADMIN_APP_ORIGIN || "http://localhost:3001";

// ---- Unsubscribe links ---------------------------------------------------
// Above CORS, every other limit and every parser: nothing may refuse one (CAL-206).
// The link carries its own signed token.
const unsubscribe: RequestHandler[] = [
  unsubscribeLimiter,
  createProxyMiddleware({
    target: IO_URL,
    changeOrigin: true,
    on: {
      proxyRes: closeWithUpstream,
      // Not the default answer, which names our own address and repeats the link.
      error: (_err, req, res) => {
        if (!("writeHead" in res)) return void res.destroy();
        if (res.headersSent) return void res.end();
        if (req.method === "POST") res.writeHead(503).end();
        else res.writeHead(302, { location: `${TENANT_APP_ORIGIN}/unsubscribe/error` }).end();
      },
    },
  }) as unknown as RequestHandler,
];
app.get("/api/email/unsubscribe", unsubscribe);
app.post("/api/email/unsubscribe", unsubscribe);

const allowedOrigins = new Set([TENANT_APP_ORIGIN, ADMIN_APP_ORIGIN]);
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.has(origin)) return cb(null, true);
      // A client error, so it is answered but not logged: it runs before any rate limit (CAL-086).
      return cb(Object.assign(new Error("origin not allowed"), { status: 403, expose: true }));
    },
    credentials: true,
  })
);

// ---- Bundle health -------------------------------------------------------
app.get("/health", (_req, res) =>
  res.json({ status: "ok", service: SERVICE, ts: new Date().toISOString() })
);

// ---- Public status aggregator -------------------------------------------
// GET /api/status — public, unauthenticated. Fans out /health to core + io
// (and self), aggregates results into one report. 5s in-memory cache.
type StatusEntry = {
  service: string;
  status: "ok" | "degraded" | "down";
  latencyMs: number | null;
  error?: string;
};

let _statusCache: { at: number; report: unknown } | null = null;
const STATUS_TTL_MS = 5_000;

async function probeHealth(label: string, url: string): Promise<StatusEntry> {
  const started = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    const ms = Date.now() - started;
    if (!res.ok) {
      return { service: label, status: "down", latencyMs: ms, error: `HTTP ${res.status}` };
    }
    const { db } = ((await res.json().catch(() => null)) ?? {}) as { db?: unknown };
    if (db === "error") return { service: label, status: "down", latencyMs: ms, error: "database unavailable" };
    const status: StatusEntry["status"] = ms > 1500 ? "degraded" : "ok";
    return { service: label, status, latencyMs: ms };
  } catch {
    return {
      service: label,
      status: "down",
      latencyMs: null,
      // This page is public: no error text (CAL-022).
      error: "unreachable",
    };
  }
}

async function statusReport(): Promise<unknown> {
  const services = await Promise.all([
    probeHealth("edge", `http://localhost:${PORT}/health`),
    probeHealth("core", `${CORE_URL}/health`),
    probeHealth("io", `${IO_URL}/health`),
  ]);
  const worst = services.reduce<"ok" | "degraded" | "down">((acc, s) => {
    if (s.status === "down") return "down";
    if (s.status === "degraded" && acc === "ok") return "degraded";
    return acc;
  }, "ok");
  const report = { status: worst, generatedAt: new Date().toISOString(), services };
  _statusCache = { at: Date.now(), report };
  return report;
}

// Requests that arrive together share one round: this route has no request limit (CAL-317).
let _statusRound: Promise<unknown> | null = null;

app.get("/api/status", async (_req, res) => {
  if (_statusCache && Date.now() - _statusCache.at < STATUS_TTL_MS) {
    return res.json(_statusCache.report);
  }
  _statusRound ??= statusReport().finally(() => {
    _statusRound = null;
  });
  res.json(await _statusRound);
});

// ---- Webhook proxies to io (RAW body, BEFORE any json parser) -----------
const rawWebhookProxy: Options = {
  target: IO_URL,
  changeOrigin: true,
  on: { proxyRes: closeWithUpstream, error: plainProxyError },
};
app.post(
  "/api/billing/webhook",
  createProxyMiddleware(rawWebhookProxy) as unknown as RequestHandler
);

// The same for Vapi: signed, so no login, and only this one path (CAL-088).
app.post(
  "/api/vapi/webhook",
  vapiWebhookLimiter,
  createProxyMiddleware(rawWebhookProxy) as unknown as RequestHandler
);

// ---- Tenant proxy targets (core / io) -----------------------------------
// Two things have to happen on every proxied request:
//   1. fixRequestBody — re-emit the JSON body that express.json() already
//      consumed (without this, PATCH/POST hangs 120s waiting for body bytes).
//   2. Restore req.originalUrl — Express strips the app.use mount path before
//      calling the proxy, so /api/settings becomes /, and core 404s with
//      "Cannot PATCH /". With pathRewrite, because it runs for every request.
const tenantProxy = (target: string): RequestHandler =>
  createProxyMiddleware({
    target,
    changeOrigin: true,
    pathRewrite: (_path, req) => (req as unknown as express.Request).originalUrl,
    on: {
      proxyReq: (proxyReq, req) => fixRequestBody(proxyReq, req),
      proxyRes: closeWithUpstream,
      error: plainProxyError,
    },
  }) as unknown as RequestHandler;

// ---- In-process apps (auth + platform) -----------------------------------
// Both sub-apps install their own express.json(); mounting them BEFORE we
// add a global json() prevents double-parsing on tenant routes.
// Mount sub-apps at `/`. Each sub-app already self-prefixes its routes
// with /api/auth or /api/platform inside createApp(); mounting here at the
// same prefix would double it (e.g. /api/platform/api/platform/auth/login).
// The limiters do need their path: without one they count every request (CAL-072).
// On every path: "//api/x" is not under "/api" for Express, but is still parsed.
app.use(addressLimiter);
// platform-service's counters. Caddy sends no visitor here; this is the second lock (CAL-082).
app.use("/internal", requireInternalToken as unknown as RequestHandler);
app.use(["/api/auth", "/api/platform/auth"], authLimiter);
// A router, so that a path is matched as the auth app matches it: `//register` too.
const accountLimits = express.Router();
// First, so that it also sees what the limiter itself refuses.
accountLimits.post("/register", giveBackRefusedSignup, signupLimiter);
accountLimits.post("/forgot-password", accountEmailLimiter);
accountLimits.post("/resend-verification", accountEmailLimiter);
app.use("/api/auth", accountLimits);
// The auth app answers these too, before the mounts further down.
app.use(["/api/developer", "/api/me", "/api/audit-log"], apiLimiter);
// Email marketing goes on as it came, before any parser (the auth and platform apps
// have one for every path): an email may be larger than their 100 KB.
// notification-service has its own limit, and checks the JWT too.
app.use("/api/email-marketing", apiLimiter, tenantAuth, tenantProxy(IO_URL));
app.use(createAuthApp());
app.use("/api/platform", platformLimiter);
app.use(createPlatformApp());

// Developer API key CRUD — JWT-protected, mounted in-process from
// auth-service. Uses the same JSON parser the auth sub-app installs.
app.use(
  "/api/developer",
  tenantAuth,
  express.json(),
  developerKeysRouter as unknown as RequestHandler
);

// /api/me — in-process from auth-service. NO tenantAuth here: the router
// uses its own permissive auth so PAST_DUE/SUSPENDED orgs can keep polling
// status + onboarding state.
app.use(
  "/api/me",
  express.json(),
  meRouter as unknown as RequestHandler
);

// Tenant audit-log viewer — in-process from auth-service.
app.use(
  "/api/audit-log",
  tenantAuth,
  express.json(),
  auditLogRouter as unknown as RequestHandler
);

// JSON parser for everything else (proxied tenant routes).
app.use(express.json());

// core bundle: campaigns, leads, crm, analytics, settings, blacklist, privacy
app.use("/api/campaigns", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/leads", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/contacts", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/notes", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/tasks", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/deals", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/stats", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/analytics", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/settings", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/blacklist", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
// GDPR export + delete (lives in crm-service, part of core bundle).
app.use("/api/privacy", apiLimiter, tenantAuth, tenantProxy(CORE_URL));

// Wave F2-F4 + F5 + F7-F8 — additional routes in campaign-service / crm /
// calling. All live inside the core or io bundle in compact deploy.
app.use("/api/onboarding", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/coaching", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/analytics-pro", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
// GoHighLevel integration (crm-service in core).
app.use("/api/ghl", apiLimiter, tenantAuth, tenantProxy(CORE_URL));
app.use("/api/ghl-oauth", apiLimiter, tenantProxy(CORE_URL));

// io bundle: vapi (calling), billing, demo, compliance, call-config, calendar
app.use("/api/vapi", apiLimiter, tenantAuth, tenantProxy(IO_URL));
app.use("/api/billing", apiLimiter, tenantAuth, tenantProxy(IO_URL));
// Demo + TCPA/CAN-SPAM compliance both live in calling-service (io bundle).
app.use("/api/demo", apiLimiter, tenantAuth, tenantProxy(IO_URL));
app.use("/api/compliance", apiLimiter, tenantAuth, tenantProxy(IO_URL));
// Wave F2-F4 — mid-call tools / prompt lab / calendar OAuth callback.
app.use("/api/call-config", apiLimiter, tenantAuth, tenantProxy(IO_URL));
app.use("/api/calendar-oauth", apiLimiter, tenantProxy(IO_URL));

// Public API v1 lives in lead-service (core bundle). Auth is via the
// publishable api-key inside the service — no tenantAuth here so the
// `cal_*` bearer token isn't rejected by the JWT middleware.
app.use("/api/v1", apiLimiter, tenantProxy(CORE_URL));

// The unsubscribe links are further up.
app.use("/api/email", apiLimiter, tenantProxy(IO_URL));

// Cold email (Wave A-E) — notification-service in io bundle.
//   /api/cold-email/admin/*    pool ops; admin-token auth inside io (NO tenant JWT)
//   /api/cold-email/sequences  tenant CRUD + launch
//   /api/cold-email/domains    tenant-owned domains + DNS verify
//   /api/cold-email/senders    sender mailboxes inside a domain
//   /api/cold-email/track      public tracking pixels + click redirects (HMAC-signed)
app.use("/api/cold-email/admin", apiLimiter, tenantProxy(IO_URL));
app.use("/api/cold-email/sequences", apiLimiter, tenantAuth, tenantProxy(IO_URL));
app.use("/api/cold-email/domains", apiLimiter, tenantAuth, tenantProxy(IO_URL));
app.use("/api/cold-email/senders", apiLimiter, tenantAuth, tenantProxy(IO_URL));
app.use("/api/cold-email/track", apiLimiter, tenantProxy(IO_URL));

// Wave D — multi-channel outreach sequences (interleave email + call).
app.use("/api/outreach", apiLimiter, tenantAuth, tenantProxy(IO_URL));

// Tenant outbound webhook management lives in crm-service (core bundle).
app.use("/api/webhooks", apiLimiter, tenantProxy(CORE_URL));

finishGuard();

requireSigningSecrets(["NEXTAUTH_SECRET", "PLATFORM_JWT_SECRET"], [], ["INTERNAL_SERVICE_TOKEN"]);
warnWeakPepper();

app.listen(PORT, () => {
  logger.info({ service: SERVICE, port: PORT }, `[Callora] ${SERVICE} listening`);
});

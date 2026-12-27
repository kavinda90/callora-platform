import "dotenv/config";
import {
  startOtel,
  makeHealthHandler,
  requestIdMiddleware,
  initSentry,
  sentryErrorHandler,
  buildStatusReport,
} from "./observability";
startOtel("api-gateway");
void initSentry("api-gateway");

import express, { type RequestHandler } from "express";
import cors from "cors";
import helmet from "helmet";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { createProxyMiddleware, type Options } from "http-proxy-middleware";
import tenantAuth, { rateLimitUser } from "./middleware/tenantAuth";
import {
  signupIpLimiter,
  forgotPasswordIpLimiter,
} from "./middleware/rateLimitIp";
import {
  campaignsHourLimiter,
  callsMinuteLimiter,
} from "./middleware/rateLimitOrg";
import { FREE_CAMPAIGN_PATHS, spendCap } from "./middleware/spendCap";
import { guardApp, closeWithUpstream, plainProxyError, type ErrorReport } from "./crashGuard";

const app = express();
const SERVICE = "api-gateway";
const PORT = Number(process.env.PORT) || 4000;
// CAL-067: before any route; finishGuard() goes after the last one.
const finishGuard = guardApp(
  app,
  SERVICE,
  (report: ErrorReport) => console.error(JSON.stringify(report)),
  sentryErrorHandler
);

app.set("trust proxy", 1);
// Wave O1 — request-id FIRST so every downstream log + Sentry capture
// can correlate. Forwarded as `x-request-id` to backend services by
// http-proxy-middleware automatically.
app.use(requestIdMiddleware);
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: "cross-origin" } }));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many auth attempts. Try again in 15 minutes." },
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

const AUTH_SERVICE_URL =
  process.env.AUTH_SERVICE_URL || "http://auth-service:4001";
const CAMPAIGN_SERVICE_URL =
  process.env.CAMPAIGN_SERVICE_URL || "http://campaign-service:4002";
const LEAD_SERVICE_URL =
  process.env.LEAD_SERVICE_URL || "http://lead-service:4003";
const CALLING_SERVICE_URL =
  process.env.CALLING_SERVICE_URL || "http://calling-service:4004";
const CRM_SERVICE_URL =
  process.env.CRM_SERVICE_URL || "http://crm-service:4005";
const BILLING_SERVICE_URL =
  process.env.BILLING_SERVICE_URL || "http://billing-service:4006";
const PLATFORM_SERVICE_URL =
  process.env.PLATFORM_SERVICE_URL || "http://platform-service:4007";
const NOTIFICATION_SERVICE_URL =
  process.env.NOTIFICATION_SERVICE_URL || "http://notification-service:4008";
const ANALYTICS_SERVICE_URL =
  process.env.ANALYTICS_SERVICE_URL || "http://analytics-service:4009";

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
    target: NOTIFICATION_SERVICE_URL,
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

// CORS — allow tenant + admin origins with credentials
const allowedOrigins = new Set([TENANT_APP_ORIGIN, ADMIN_APP_ORIGIN]);
app.use(
  cors({
    origin: (origin, callback) => {
      // allow non-browser requests (no origin) and whitelisted origins
      if (!origin || allowedOrigins.has(origin)) {
        return callback(null, true);
      }
      // A client error, so it is answered but not logged: it runs before any rate limit (CAL-086).
      return callback(Object.assign(new Error("origin not allowed"), { status: 403, expose: true }));
    },
    credentials: true,
  })
);

// Health check (before any auth). The gateway doesn't own DB/queue itself,
// so it just reports its own uptime + version.
app.get("/health", makeHealthHandler({ serviceName: SERVICE }));

// Wave O2 — public OpenAPI spec for the docs site + third-party
// consumers. Cached forever in-process; CDN-cacheable too.
import { OPENAPI_SPEC } from "./openapi";
app.get("/api/openapi.json", (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  res.json(OPENAPI_SPEC);
});

// Wave O1 — public status aggregator. Polls each service /health with a
// 2.5s timeout, 5s in-memory cache so the public status page can hit
// this once per second without melting the cluster.
app.get("/api/status", async (_req, res) => {
  const targets = [
    { service: "auth-service",        url: AUTH_SERVICE_URL },
    { service: "campaign-service",    url: CAMPAIGN_SERVICE_URL },
    { service: "lead-service",        url: LEAD_SERVICE_URL },
    { service: "calling-service",     url: CALLING_SERVICE_URL },
    { service: "crm-service",         url: CRM_SERVICE_URL },
    { service: "billing-service",     url: BILLING_SERVICE_URL },
    { service: "platform-service",    url: PLATFORM_SERVICE_URL },
    { service: "notification-service",url: NOTIFICATION_SERVICE_URL },
    { service: "analytics-service",   url: ANALYTICS_SERVICE_URL },
  ];
  const report = await buildStatusReport(targets);
  res.status(report.status === "ok" ? 200 : 503).json(report);
});

// ---------------------------------------------------------------------------
// Stripe webhook MUST be proxied with the raw body intact.
// http-proxy-middleware streams the request body without parsing, so
// registering this proxy BEFORE express.json() preserves the raw bytes
// required for Stripe's signature verification in billing-service.
// ---------------------------------------------------------------------------
const stripeWebhookProxy: Options = {
  target: BILLING_SERVICE_URL,
  changeOrigin: true,
  on: { proxyRes: closeWithUpstream, error: plainProxyError },
  // Preserve original path (/api/billing/webhook).
};
app.post(
  "/api/billing/webhook",
  createProxyMiddleware(stripeWebhookProxy) as unknown as RequestHandler
);

// Vapi's webhook too: signed, so no login, and only this one path (CAL-088).
const vapiWebhookProxy: Options = {
  target: CALLING_SERVICE_URL,
  changeOrigin: true,
  on: { proxyRes: closeWithUpstream, error: plainProxyError },
};
app.post(
  "/api/vapi/webhook",
  vapiWebhookLimiter,
  createProxyMiddleware(vapiWebhookProxy) as unknown as RequestHandler
);

// ---------------------------------------------------------------------------
// Resend webhook MUST also be proxied with the raw body intact (HMAC sig).
// Same pattern as Stripe — register BEFORE express.json().
// ---------------------------------------------------------------------------
const resendWebhookProxy: Options = {
  target: NOTIFICATION_SERVICE_URL,
  changeOrigin: true,
  on: { proxyRes: closeWithUpstream, error: plainProxyError },
};
app.post(
  "/api/email/webhook/resend",
  createProxyMiddleware(resendWebhookProxy) as unknown as RequestHandler
);

// Cold-email inbound parse webhook — raw body required for HMAC.
app.post(
  "/api/cold-email/inbound/resend",
  createProxyMiddleware(resendWebhookProxy) as unknown as RequestHandler
);

// Wave G1 — GHL webhook: raw body required for HMAC signature verification.
const ghlWebhookProxy: Options = {
  target: CRM_SERVICE_URL,
  changeOrigin: true,
  on: { proxyRes: closeWithUpstream, error: plainProxyError },
};
app.post(
  "/api/ghl-webhook",
  createProxyMiddleware(ghlWebhookProxy) as unknown as RequestHandler
);

const tenantProxy = (target: string): RequestHandler =>
  createProxyMiddleware({
    target,
    changeOrigin: true,
    // Express takes the mount path off, and the services expect the whole path.
    pathRewrite: (_path, req) => (req as unknown as express.Request).originalUrl,
    on: { proxyRes: closeWithUpstream, error: plainProxyError },
  }) as unknown as RequestHandler;

// Email marketing goes on as it came, before the parser: an email may be larger than
// the parser's 100 KB. notification-service has its own limit, and checks the JWT too.
app.use(
  "/api/email-marketing",
  apiLimiter,
  tenantAuth,
  tenantProxy(NOTIFICATION_SERVICE_URL)
);

// JSON parsing for everything else
app.use(express.json());

// ---------------------------------------------------------------------------
// Platform routes — NO tenant JWT check. The platform-service uses its own
// PLATFORM_JWT_SECRET and verifies platform-admin tokens internally.
// ---------------------------------------------------------------------------
app.use(
  "/api/platform",
  platformLimiter,
  createProxyMiddleware({
    target: PLATFORM_SERVICE_URL,
    changeOrigin: true,
    on: { proxyRes: closeWithUpstream, error: plainProxyError },
  }) as unknown as RequestHandler
);

// ---------------------------------------------------------------------------
// Tenant routes — require a valid tenant JWT. The middleware verifies the
// bearer token and forwards x-user-id / x-organization-id / x-user-role
// headers downstream so each microservice trusts the gateway's decision.
// ---------------------------------------------------------------------------
// Per-IP rate limits on signup + password-reset BEFORE the generic /api/auth proxy.
// These only run for the specific paths/methods.
// A router, so that `//register` is matched too, as auth-service does (CAL-145).
const accountLimits = express.Router();
accountLimits.post("/register", signupIpLimiter);
accountLimits.post("/forgot-password", forgotPasswordIpLimiter);
accountLimits.post("/resend-verification", forgotPasswordIpLimiter);
app.use("/api/auth", accountLimits);

app.use("/api/auth", authLimiter, tenantProxy(AUTH_SERVICE_URL));

// /api/me lives in auth-service. It uses its OWN permissive auth so that
// PAST_DUE/SUSPENDED orgs can still poll status + onboarding state — we do
// not run tenantAuth here (which would 402 those orgs).
app.use("/api/me", apiLimiter, tenantProxy(AUTH_SERVICE_URL));

// Tenant audit-log viewer (org-scoped reads) — lives in auth-service since
// it's an account-level read with no domain dependencies.
app.use("/api/audit-log", apiLimiter, tenantAuth, tenantProxy(AUTH_SERVICE_URL));

// Tenant-facing developer API key CRUD lives in auth-service. JWT-protected:
// only the tenant who owns the key can list/create/revoke their own keys.
app.use(
  "/api/developer",
  apiLimiter,
  tenantAuth,
  tenantProxy(AUTH_SERVICE_URL)
);

// Public API v1 — external integrations (Zapier-style). Auth is via the
// tenant's publishable API key (`cal_*`), validated INSIDE lead-service.
// We deliberately do NOT run tenantAuth here (it would reject the api-key
// bearer token); the gateway just rate-limits + proxies.
app.use("/api/v1", apiLimiter, tenantProxy(LEAD_SERVICE_URL));

// Campaigns: per-org hourly cap on POST (campaign creation) + spend cap on
// "campaign-run" trigger endpoint.
app.use(
  "/api/campaigns",
  apiLimiter,
  tenantAuth,
  campaignsHourLimiter,
  spendCap({ action: "campaign-run", free: FREE_CAMPAIGN_PATHS }),
  tenantProxy(CAMPAIGN_SERVICE_URL)
);

// Leads: spend cap on lead-scrape POST.
app.use(
  "/api/leads",
  apiLimiter,
  tenantAuth,
  spendCap({ action: "lead-scrape" }),
  tenantProxy(LEAD_SERVICE_URL)
);

// Vapi/calling: per-minute call cap + spend cap on call-trigger POST.
app.use(
  "/api/vapi",
  apiLimiter,
  tenantAuth,
  callsMinuteLimiter,
  spendCap({ action: "call-trigger" }),
  tenantProxy(CALLING_SERVICE_URL)
);

// One-shot demo call flow lives in calling-service.
app.use(
  "/api/demo",
  apiLimiter,
  tenantAuth,
  callsMinuteLimiter,
  spendCap({ action: "call-trigger" }),
  tenantProxy(CALLING_SERVICE_URL)
);

// TCPA/CAN-SPAM compliance routes (DNC + email suppressions).
app.use("/api/compliance", apiLimiter, tenantAuth, tenantProxy(CALLING_SERVICE_URL));
// Wave F2 — call-tool config (availability rules, pricing catalog,
// escalation routes, booking + tool-event read views).
app.use("/api/call-config", apiLimiter, tenantAuth, tenantProxy(CALLING_SERVICE_URL));
// Wave F5 — coaching digests live in campaign-service (next to the analyzer/worker).
app.use("/api/coaching", apiLimiter, tenantAuth, tenantProxy(CAMPAIGN_SERVICE_URL));
// Wave F7 + F8 — cost rollup + scorecards + cohort funnel.
app.use("/api/analytics-pro", apiLimiter, tenantAuth, tenantProxy(CAMPAIGN_SERVICE_URL));
// Wave O2 — onboarding checklist + sandbox toggle + templates.
app.use("/api/onboarding", apiLimiter, tenantAuth, tenantProxy(CAMPAIGN_SERVICE_URL));
// Wave G1 — GoHighLevel integration lives in crm-service.
//   /api/ghl/*         tenant-authed connection mgmt + sync ops
//   /api/ghl-oauth/*   public OAuth callback (no JWT, state HMAC-signed)
//   /api/ghl-webhook   public inbound webhook (no JWT, signature-verified, raw body)
app.use("/api/ghl", apiLimiter, tenantAuth, tenantProxy(CRM_SERVICE_URL));
app.use("/api/ghl-oauth", apiLimiter, tenantProxy(CRM_SERVICE_URL));
// /api/ghl-webhook is already registered above with raw-body proxy.
// Wave F3 — public OAuth callback for Google Calendar / Outlook. No
// tenant auth (browser comes back from the provider with a signed
// `state` param that calling-service validates).
app.use("/api/calendar-oauth", apiLimiter, tenantProxy(CALLING_SERVICE_URL));

// CRM service hosts multiple resource paths
app.use("/api/contacts", apiLimiter, tenantAuth, tenantProxy(CRM_SERVICE_URL));
app.use("/api/notes", apiLimiter, tenantAuth, tenantProxy(CRM_SERVICE_URL));
app.use("/api/tasks", apiLimiter, tenantAuth, tenantProxy(CRM_SERVICE_URL));
app.use("/api/deals", apiLimiter, tenantAuth, tenantProxy(CRM_SERVICE_URL));
// GDPR export + delete live next to the tenant CRUD they touch.
app.use("/api/privacy", apiLimiter, tenantAuth, tenantProxy(CRM_SERVICE_URL));

// Remaining /api/billing/* (webhook already handled above)
app.use("/api/billing", apiLimiter, tenantAuth, tenantProxy(BILLING_SERVICE_URL));

// Analytics
app.use("/api/stats", apiLimiter, tenantAuth, tenantProxy(ANALYTICS_SERVICE_URL));
app.use("/api/analytics", apiLimiter, tenantAuth, tenantProxy(ANALYTICS_SERVICE_URL));
app.use("/api/settings", apiLimiter, tenantAuth, tenantProxy(CAMPAIGN_SERVICE_URL));
app.use("/api/blacklist", apiLimiter, tenantAuth, tenantProxy(LEAD_SERVICE_URL));

// `/api/email/webhook/resend` (raw body) and the unsubscribe links are further up.
app.use("/api/email", apiLimiter, tenantProxy(NOTIFICATION_SERVICE_URL));

// Cold email — Wave A.
//   /api/cold-email/admin/*      pool ops; auth is the admin token verified
//                                inside notification-service (NO tenant JWT).
//   /api/cold-email/sequences/*  tenant CRUD + launch; tenant JWT required.
app.use(
  "/api/cold-email/admin",
  apiLimiter,
  tenantProxy(NOTIFICATION_SERVICE_URL)
);
app.use(
  "/api/cold-email/sequences",
  apiLimiter,
  tenantAuth,
  tenantProxy(NOTIFICATION_SERVICE_URL)
);
// Wave E — tenant-owned domains + sender mailboxes (org-scoped CRUD).
app.use(
  "/api/cold-email/domains",
  apiLimiter,
  tenantAuth,
  tenantProxy(NOTIFICATION_SERVICE_URL)
);
app.use(
  "/api/cold-email/senders",
  apiLimiter,
  tenantAuth,
  tenantProxy(NOTIFICATION_SERVICE_URL)
);
// Wave B — public tracking endpoints (HMAC-signed). NO auth — recipients
// click these from inboxes. Rate-limited only.
app.use(
  "/api/cold-email/track",
  apiLimiter,
  tenantProxy(NOTIFICATION_SERVICE_URL)
);

// Wave D — multi-channel outreach sequences. Tenant JWT required.
app.use(
  "/api/outreach/sequences",
  apiLimiter,
  tenantAuth,
  tenantProxy(NOTIFICATION_SERVICE_URL)
);

// Tenant outbound webhook management lives in crm-service (CRM events out).
app.use(
  "/api/webhooks",
  apiLimiter,
  tenantProxy(CRM_SERVICE_URL)
);

// Sentry error handler, then the final one: MUST be after all routes / proxies.
finishGuard();

app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`[Callora] ${SERVICE} listening on port ${PORT}`);
});

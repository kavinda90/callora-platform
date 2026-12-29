/**
 * Wave O2 — Hand-curated OpenAPI 3.1 spec for the public API surface.
 *
 * Covers only the routes we promise to keep stable: auth, leads,
 * campaigns, contacts, deals, tasks, notes, webhooks, onboarding,
 * status. Internal /internal/* and admin /api/platform/* are
 * intentionally absent.
 *
 * Returned as JSON from GET /api/openapi.json so Mintlify (or any
 * OpenAPI consumer) can pull it directly.
 */

export const OPENAPI_SPEC = {
  openapi: "3.1.0",
  info: {
    title: "Callora API",
    version: "1.0.0",
    description: "Multi-tenant AI cold-calling + CRM platform.",
    contact: { name: "Callora Support", url: "https://callora.com/support" },
  },
  servers: [
    { url: "https://api.callora.com", description: "Production" },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      publishableKey: { type: "http", scheme: "bearer", description: "Secret cal_... key from Settings → Developer" },
    },
    schemas: {
      Error: {
        type: "object",
        properties: { error: { type: "string" }, message: { type: "string" } },
      },
      Campaign: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          type: { type: "string", enum: ["AI", "CSV"] },
          status: { type: "string", enum: ["DRAFT", "RUNNING", "COMPLETED", "PAUSED_QUOTA", "CANCELLED", "FAILED"] },
          prompt: { type: "string", nullable: true },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      Lead: {
        type: "object",
        properties: {
          id: { type: "string" },
          businessName: { type: "string" },
          phone: { type: "string", nullable: true },
          status: { type: "string" },
          interestScore: { type: "integer" },
          score: { type: "integer", nullable: true },
          industry: { type: "string", nullable: true },
        },
      },
      OnboardingChecklist: {
        type: "object",
        properties: {
          sandboxMode: { type: "boolean" },
          completed: { type: "integer" },
          total: { type: "integer" },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                key: { type: "string" },
                label: { type: "string" },
                done: { type: "boolean" },
                href: { type: "string", nullable: true },
              },
            },
          },
        },
      },
      StatusReport: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["ok", "degraded", "down"] },
          generatedAt: { type: "string", format: "date-time" },
          services: {
            type: "array",
            items: {
              type: "object",
              properties: {
                service: { type: "string" },
                status: { type: "string" },
                latencyMs: { type: "integer", nullable: true },
                error: { type: "string", nullable: true },
              },
            },
          },
        },
      },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    "/api/status": {
      get: {
        summary: "Public service status aggregator",
        security: [],
        responses: {
          "200": { description: "All systems operational", content: { "application/json": { schema: { $ref: "#/components/schemas/StatusReport" } } } },
          "503": { description: "Degraded or down", content: { "application/json": { schema: { $ref: "#/components/schemas/StatusReport" } } } },
        },
      },
    },
    "/api/auth/login": {
      post: {
        summary: "Login",
        security: [],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["email", "password"], properties: { email: { type: "string" }, password: { type: "string" } } } } },
        },
        responses: {
          "200": { description: "OK", content: { "application/json": { schema: { type: "object", properties: { accessToken: { type: "string" } } } } } },
          "401": { description: "Invalid credentials" },
        },
      },
    },
    "/api/campaigns": {
      get: { summary: "List campaigns", responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Campaign" } } } } } } },
      post: {
        summary: "Create campaign",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name", "type"], properties: { name: { type: "string" }, type: { type: "string", enum: ["AI", "CSV"] }, prompt: { type: "string" } } } } } },
        responses: { "201": { description: "Created", content: { "application/json": { schema: { $ref: "#/components/schemas/Campaign" } } } } },
      },
    },
    "/api/campaigns/{id}": {
      get: {
        summary: "Get campaign",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Campaign" } } } }, "404": { description: "Not found" } },
      },
      patch: {
        summary: "Update campaign",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { name: { type: "string" }, prompt: { type: "string" }, status: { type: "string" } } } } } },
        responses: { "200": { description: "OK" } },
      },
    },
    "/api/leads": {
      get: { summary: "List leads", responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Lead" } } } } } } },
    },
    "/api/leads/{id}": {
      get: { summary: "Get lead", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Lead" } } } } } },
      patch: { summary: "Update lead", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "OK" } } },
    },
    "/api/onboarding/checklist": {
      get: { summary: "Onboarding progress", responses: { "200": { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/OnboardingChecklist" } } } } } },
    },
    "/api/onboarding/sandbox": {
      post: {
        summary: "Toggle sandbox mode (admins only)",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["enabled"], properties: { enabled: { type: "boolean" } } } } } },
        responses: { "200": { description: "OK" }, "403": { description: "Not an admin" } },
      },
    },
    "/api/onboarding/templates": {
      get: { summary: "List campaign templates", responses: { "200": { description: "OK" } } },
    },
    "/api/onboarding/templates/{slug}/clone": {
      post: { summary: "Clone a template into a draft campaign", parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }], responses: { "201": { description: "Created" } } },
    },
  },
} as const;

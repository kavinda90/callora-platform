/**
 * Wave G1 — GoHighLevel REST client.
 *
 * Zero-SDK; GHL exposes a clean REST API at services.leadconnectorhq.com.
 * All calls go through callWithRefresh so a 401 triggers a one-shot
 * refresh-token swap before retrying.
 *
 * OAuth flow:
 *   buildAuthorizeUrl(state) → user redirected to GHL consent screen
 *   exchangeCodeForTokens(code) → swap auth code for access + refresh
 *   refreshAccessToken(connectionId) → lazy refresh on 401 / expiry
 */

import { prisma, getSecret, logger, assertCanSeal, openToken, sealToken, TOKEN_UNREADABLE } from "@callora/shared";

const GHL_API_BASE = "https://services.leadconnectorhq.com";
const GHL_API_VERSION = "2021-07-28"; // latest GA at time of writing

const PUBLIC_GATEWAY_URL =
  process.env.PUBLIC_GATEWAY_URL || process.env.APP_URL || "http://localhost:4000";
const OAUTH_REDIRECT_PATH = "/api/ghl-oauth/callback";

export const GHL_SCOPES = [
  "contacts.readonly",
  "contacts.write",
  "opportunities.readonly",
  "opportunities.write",
  "locations.readonly",
  "users.readonly",
  "calendars.readonly",
  "calendars/events.write",
].join(" ");

// ---------------------------------------------------------------------
// OAuth helpers
// ---------------------------------------------------------------------

export async function buildAuthorizeUrl(state: string): Promise<string> {
  const clientId = await getSecret("GHL_CLIENT_ID", "crm-service");
  const redirectUri = `${PUBLIC_GATEWAY_URL}${OAUTH_REDIRECT_PATH}`;
  const params = new URLSearchParams({
    response_type: "code",
    redirect_uri: redirectUri,
    client_id: clientId,
    scope: GHL_SCOPES,
    state,
  });
  return `https://marketplace.gohighlevel.com/oauth/chooselocation?${params.toString()}`;
}

export interface GhlTokenResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope?: string;
  locationId?: string;
  companyId?: string;
  userId?: string;
  userType?: string;
}

export async function exchangeCodeForTokens(code: string): Promise<GhlTokenResponse> {
  const clientId = await getSecret("GHL_CLIENT_ID", "crm-service");
  const clientSecret = await getSecret("GHL_CLIENT_SECRET", "crm-service");
  const redirectUri = `${PUBLIC_GATEWAY_URL}${OAUTH_REDIRECT_PATH}`;
  const r = await fetch(`${GHL_API_BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    }),
  });
  if (!r.ok) {
    throw new Error(`ghl_token_exchange_${r.status}`);
  }
  const j = (await r.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    scope?: string;
    locationId?: string;
    companyId?: string;
    userId?: string;
    userType?: string;
  };
  return {
    accessToken: j.access_token,
    refreshToken: j.refresh_token,
    expiresIn: j.expires_in,
    scope: j.scope,
    locationId: j.locationId,
    companyId: j.companyId,
    userId: j.userId,
    userType: j.userType,
  };
}

/**
 * What may be stored, shown or logged of an error: one of our own codes, such as
 * "ghl_post_note_403". Anything else can hold a vendor's or the database's text (CAL-113).
 */
export function errorCode(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  return /^\w{1,64}(?::\d{3})?$/.test(message) ? message : "request_failed";
}

/** For the customer. */
const RECONNECT = "GoHighLevel no longer lets Callora in. Disconnect it and connect it again, then set up the field mapping once more.";

/** Opens a stored key. One that can't be read any more asks the customer to connect again (CAL-083). */
async function openKey(conn: { id: string; accessToken: string }, stored: string): Promise<string> {
  try {
    return openToken(stored);
  } catch (err) {
    if (errorCode(err) === TOKEN_UNREADABLE) {
      // Only if it wasn't connected again meanwhile.
      await prisma.ghlConnection.updateMany({
        where: { id: conn.id, accessToken: conn.accessToken, status: "ACTIVE" },
        data: { status: "ERROR", errorMessage: RECONNECT },
      });
    }
    throw err;
  }
}

async function refreshAccessToken(connectionId: string): Promise<string | null> {
  const conn = await prisma.ghlConnection.findUnique({ where: { id: connectionId } });
  if (!conn) return null;
  try {
    // Before the vendor is asked: it may take a refresh key only once.
    assertCanSeal();
    const refreshToken = await openKey(conn, conn.refreshToken);
    const clientId = await getSecret("GHL_CLIENT_ID", "crm-service");
    const clientSecret = await getSecret("GHL_CLIENT_SECRET", "crm-service");
    const r = await fetch(`${GHL_API_BASE}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    });
    if (!r.ok) {
      logger.warn({ conn: connectionId, status: r.status }, "[ghl] refresh refused");
      // Only a refused grant: an outage ends by itself.
      if (r.status === 400 || r.status === 401) {
        await prisma.ghlConnection.update({
          where: { id: connectionId },
          data: { status: "ERROR", errorMessage: RECONNECT },
        });
      }
      return null;
    }
    const j = (await r.json()) as { access_token: string; refresh_token?: string; expires_in: number };
    // Never bring back a connection that was revoked meanwhile (CAL-070).
    const saved = await prisma.ghlConnection.updateMany({
      where: { id: connectionId, status: { not: "REVOKED" } },
      data: {
        accessToken: sealToken(j.access_token),
        refreshToken: sealToken(j.refresh_token ?? refreshToken),
        tokenExpiresAt: new Date(Date.now() + (j.expires_in - 60) * 1000),
        status: "ACTIVE",
        errorMessage: null,
      },
    });
    if (!saved.count) return null;
    return j.access_token;
  } catch (err) {
    logger.warn({ err: errorCode(err) }, "[ghl] refresh failed");
    return null;
  }
}

// ---------------------------------------------------------------------
// Authenticated request wrapper
// ---------------------------------------------------------------------

interface CallOpts {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
}

async function callWithRefresh(connectionId: string, opts: CallOpts): Promise<Response> {
  let conn = await prisma.ghlConnection.findUnique({ where: { id: connectionId } });
  if (!conn) throw new Error("ghl_connection_missing");
  let token = await openKey(conn, conn.accessToken);
  if (conn.tokenExpiresAt.getTime() < Date.now() + 30_000) {
    const refreshed = await refreshAccessToken(connectionId);
    if (refreshed) token = refreshed;
  }

  const doFetch = (t: string) =>
    fetch(`${GHL_API_BASE}${opts.path}`, {
      method: opts.method ?? "GET",
      headers: {
        Authorization: `Bearer ${t}`,
        Version: GHL_API_VERSION,
        Accept: "application/json",
        ...(opts.body ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });

  let r = await doFetch(token);
  if (r.status === 401) {
    const refreshed = await refreshAccessToken(connectionId);
    if (refreshed) r = await doFetch(refreshed);
  }
  return r;
}

// ---------------------------------------------------------------------
// High-level operations used by the sync engine
// ---------------------------------------------------------------------

export interface GhlContact {
  id: string;
  locationId: string;
  firstName?: string;
  lastName?: string;
  name?: string;
  companyName?: string;
  email?: string;
  phone?: string;
  customFields?: Array<{ id: string; value: string }>;
}

export async function getContact(connectionId: string, contactId: string): Promise<GhlContact | null> {
  const r = await callWithRefresh(connectionId, { path: `/contacts/${contactId}` });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`ghl_get_contact_${r.status}`);
  const j = (await r.json()) as { contact: GhlContact };
  return j.contact;
}

export async function postContactNote(args: {
  connectionId: string;
  contactId: string;
  body: string;
  userId?: string;
}): Promise<{ id: string } | null> {
  const r = await callWithRefresh(args.connectionId, {
    method: "POST",
    path: `/contacts/${args.contactId}/notes`,
    body: { body: args.body, userId: args.userId },
  });
  if (!r.ok) {
    throw new Error(`ghl_post_note_${r.status}`);
  }
  const j = (await r.json()) as { note: { id: string } };
  return j.note;
}

export async function updateContactCustomField(args: {
  connectionId: string;
  locationId: string;
  contactId: string;
  customFieldId: string;
  value: string;
}): Promise<void> {
  const r = await callWithRefresh(args.connectionId, {
    method: "PUT",
    path: `/contacts/${args.contactId}`,
    body: {
      locationId: args.locationId,
      customFields: [{ id: args.customFieldId, field_value: args.value }],
    },
  });
  if (!r.ok) {
    throw new Error(`ghl_update_contact_${r.status}`);
  }
}

export async function ensureStatusCustomField(connectionId: string, locationId: string): Promise<string | null> {
  // List existing custom fields, look for "Callora Status".
  const r = await callWithRefresh(connectionId, {
    path: `/locations/${locationId}/customFields?model=contact`,
  });
  if (!r.ok) return null;
  const j = (await r.json()) as { customFields?: Array<{ id: string; name: string }> };
  const found = (j.customFields ?? []).find((f) => f.name === "Callora Status");
  if (found) return found.id;
  // Create it.
  const c = await callWithRefresh(connectionId, {
    method: "POST",
    path: `/locations/${locationId}/customFields`,
    body: {
      name: "Callora Status",
      dataType: "TEXT",
      placeholder: "NEW | CALLED | QUALIFIED | DISQUALIFIED",
      model: "contact",
    },
  });
  if (!c.ok) return null;
  const cj = (await c.json()) as { customField?: { id: string } };
  return cj.customField?.id ?? null;
}

export interface GhlCalendarEventInput {
  calendarId: string;
  locationId: string;
  contactId: string;
  startTime: string; // ISO
  endTime: string;
  title: string;
  appointmentStatus?: "confirmed" | "new" | "noshow" | "cancelled";
  meetingLocationType?: "phone" | "address" | "custom";
  notes?: string;
}

export async function createCalendarEvent(connectionId: string, input: GhlCalendarEventInput): Promise<{ id: string } | null> {
  const r = await callWithRefresh(connectionId, {
    method: "POST",
    path: "/calendars/events/appointments",
    body: input,
  });
  if (!r.ok) throw new Error(`ghl_create_event_${r.status}`);
  const j = (await r.json()) as { id: string };
  return { id: j.id };
}

export async function listCalendars(connectionId: string, locationId: string): Promise<Array<{ id: string; name: string }>> {
  const r = await callWithRefresh(connectionId, { path: `/calendars/?locationId=${locationId}` });
  if (!r.ok) return [];
  const j = (await r.json()) as { calendars?: Array<{ id: string; name: string }> };
  return j.calendars ?? [];
}

// ---------------------------------------------------------------------
// Opportunities + pipelines (Wave G2)
// ---------------------------------------------------------------------

export interface GhlPipeline {
  id: string;
  name: string;
  stages: Array<{ id: string; name: string; position: number }>;
}

export async function listPipelines(connectionId: string, locationId: string): Promise<GhlPipeline[]> {
  const r = await callWithRefresh(connectionId, {
    path: `/opportunities/pipelines?locationId=${locationId}`,
  });
  if (!r.ok) return [];
  const j = (await r.json()) as { pipelines?: GhlPipeline[] };
  return j.pipelines ?? [];
}

export interface GhlOpportunity {
  id: string;
  name: string;
  pipelineId: string;
  pipelineStageId: string;
  status: string;
  monetaryValue?: number;
  contactId?: string;
  locationId: string;
}

export async function getOpportunity(connectionId: string, opportunityId: string): Promise<GhlOpportunity | null> {
  const r = await callWithRefresh(connectionId, { path: `/opportunities/${opportunityId}` });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`ghl_get_opp_${r.status}`);
  const j = (await r.json()) as { opportunity: GhlOpportunity };
  return j.opportunity;
}

export async function upsertOpportunity(args: {
  connectionId: string;
  locationId: string;
  pipelineId: string;
  pipelineStageId: string;
  contactId: string;
  name: string;
  monetaryValue?: number;
  status?: string;
  opportunityId?: string; // when set, PUT (update); else POST (create)
}): Promise<{ id: string } | null> {
  const body = {
    locationId: args.locationId,
    pipelineId: args.pipelineId,
    pipelineStageId: args.pipelineStageId,
    contactId: args.contactId,
    name: args.name,
    monetaryValue: args.monetaryValue,
    status: args.status ?? "open",
  };
  const r = await callWithRefresh(args.connectionId, args.opportunityId
    ? { method: "PUT", path: `/opportunities/${args.opportunityId}`, body }
    : { method: "POST", path: `/opportunities/`, body });
  if (!r.ok) throw new Error(`ghl_upsert_opp_${r.status}`);
  const j = (await r.json()) as { opportunity?: { id: string }; id?: string };
  const id = j.opportunity?.id ?? j.id;
  return id ? { id } : null;
}

// ---------------------------------------------------------------------
// Custom fields list (for the field-map editor in the tenant UI)
// ---------------------------------------------------------------------

export interface GhlCustomField {
  id: string;
  name: string;
  fieldKey?: string;
  dataType?: string;
}

export async function listContacts(args: {
  connectionId: string;
  locationId: string;
  startAfter?: string | null;
  limit?: number;
}): Promise<{ contacts: GhlContact[]; nextStartAfter: string | null }> {
  const params = new URLSearchParams({
    locationId: args.locationId,
    limit: String(args.limit ?? 100),
  });
  if (args.startAfter) params.set("startAfter", args.startAfter);
  const r = await callWithRefresh(args.connectionId, { path: `/contacts/?${params.toString()}` });
  if (!r.ok) return { contacts: [], nextStartAfter: null };
  const j = (await r.json()) as { contacts?: GhlContact[]; meta?: { nextPageUrl?: string; startAfterId?: string } };
  return {
    contacts: j.contacts ?? [],
    nextStartAfter: j.meta?.startAfterId ?? null,
  };
}

export async function listContactCustomFields(connectionId: string, locationId: string): Promise<GhlCustomField[]> {
  const r = await callWithRefresh(connectionId, {
    path: `/locations/${locationId}/customFields?model=contact`,
  });
  if (!r.ok) return [];
  const j = (await r.json()) as { customFields?: GhlCustomField[] };
  return j.customFields ?? [];
}

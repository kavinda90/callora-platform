/**
 * Wave F3 — Google Calendar + Outlook calendar sync adapters.
 *
 * Single entrypoint per direction:
 *   - listBusyForOrg(orgId, from, to) → busy ranges (subtracted from
 *     check_calendar_availability output)
 *   - syncBookingToProvider(...)      → creates the external event after
 *     book_meeting writes the local CalendarBooking row
 *
 * Token refresh is lazy — we attempt the call with the current accessToken;
 * a 401 triggers a refresh + one retry. Refresh failures flip the
 * connection status to ERROR and are surfaced in the UI.
 *
 * No SDKs — we hit the REST endpoints directly to keep the dependency
 * footprint zero. Both providers expose simple JSON APIs.
 */

import { prisma, logger, assertCanSeal, openToken, sealToken, TOKEN_UNREADABLE } from "@callora/shared";
import { getServiceSecret } from "../config.js";

type Provider = "GOOGLE" | "OUTLOOK";

/**
 * What may be stored, shown or logged of an error: one of our own codes, such as
 * "google_create:403". Anything else can hold a vendor's or the database's text (CAL-113).
 */
export function errorCode(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  return /^\w{1,64}(?::\d{3})?$/.test(message) ? message : "request_failed";
}

/** For the customer. */
const RECONNECT = "This calendar no longer lets Callora in. Disconnect it and connect it again.";

const PUBLIC_GATEWAY_URL =
  process.env.PUBLIC_GATEWAY_URL || process.env.APP_URL || "http://localhost:4000";
const OAUTH_REDIRECT_PATH = "/api/calendar-oauth/callback";

// ---------------------------------------------------------------------
// Public OAuth helpers
// ---------------------------------------------------------------------

export interface OAuthStartUrl {
  provider: Provider;
  url: string;
  state: string;
}

export async function buildAuthorizeUrl(
  provider: Provider,
  state: string,
): Promise<OAuthStartUrl> {
  const redirectUri = `${PUBLIC_GATEWAY_URL}${OAUTH_REDIRECT_PATH}`;
  if (provider === "GOOGLE") {
    const clientId = await getServiceSecret("GOOGLE_CALENDAR_CLIENT_ID");
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: [
        "https://www.googleapis.com/auth/calendar.events",
        "https://www.googleapis.com/auth/calendar.readonly",
        "openid", "email",
      ].join(" "),
      access_type: "offline",
      prompt: "consent",
      state,
    });
    return {
      provider,
      state,
      url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    };
  }
  // OUTLOOK
  const clientId = await getServiceSecret("MICROSOFT_OAUTH_CLIENT_ID");
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    response_mode: "query",
    scope: "offline_access Calendars.ReadWrite User.Read",
    state,
  });
  return {
    provider,
    state,
    url: `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${params.toString()}`,
  };
}

export async function exchangeCodeForTokens(provider: Provider, code: string): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scope?: string;
  email?: string;
}> {
  const redirectUri = `${PUBLIC_GATEWAY_URL}${OAUTH_REDIRECT_PATH}`;
  if (provider === "GOOGLE") {
    const clientId = await getServiceSecret("GOOGLE_CALENDAR_CLIENT_ID");
    const clientSecret = await getServiceSecret("GOOGLE_CALENDAR_CLIENT_SECRET");
    const body = new URLSearchParams({
      code, client_id: clientId, client_secret: clientSecret,
      grant_type: "authorization_code", redirect_uri: redirectUri,
    });
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!r.ok) throw new Error(`google_token_exchange_failed:${r.status}`);
    const json = await r.json() as { access_token: string; refresh_token?: string; expires_in: number; scope?: string; id_token?: string };
    let email: string | undefined;
    if (json.id_token) {
      try {
        const payload = json.id_token.split(".")[1];
        const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
        email = decoded.email;
      } catch { /* ignore */ }
    }
    return {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? null,
      expiresIn: json.expires_in,
      scope: json.scope,
      email,
    };
  }
  const clientId = await getServiceSecret("MICROSOFT_OAUTH_CLIENT_ID");
  const clientSecret = await getServiceSecret("MICROSOFT_OAUTH_CLIENT_SECRET");
  const body = new URLSearchParams({
    code, client_id: clientId, client_secret: clientSecret,
    grant_type: "authorization_code", redirect_uri: redirectUri,
  });
  const r = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!r.ok) throw new Error(`outlook_token_exchange_failed:${r.status}`);
  const json = await r.json() as { access_token: string; refresh_token?: string; expires_in: number; scope?: string };
  let email: string | undefined;
  try {
    const me = await fetch("https://graph.microsoft.com/v1.0/me", {
      headers: { Authorization: `Bearer ${json.access_token}` },
    });
    if (me.ok) {
      const meJson = await me.json() as { mail?: string; userPrincipalName?: string };
      email = meJson.mail || meJson.userPrincipalName;
    }
  } catch { /* ignore */ }
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? null,
    expiresIn: json.expires_in,
    scope: json.scope,
    email,
  };
}

// ---------------------------------------------------------------------
// Token refresh
// ---------------------------------------------------------------------

/** Opens a stored key. One that can't be read any more asks the customer to connect again (CAL-083). */
async function openKey(conn: { id: string; accessToken: string }, stored: string): Promise<string> {
  try {
    return openToken(stored);
  } catch (err) {
    if (errorCode(err) === TOKEN_UNREADABLE) {
      // Only if it wasn't connected again meanwhile.
      await prisma.calendarConnection.updateMany({
        where: { id: conn.id, accessToken: conn.accessToken, status: "ACTIVE" },
        data: { status: "ERROR", errorMessage: RECONNECT },
      });
    }
    throw err;
  }
}

async function refreshAccessToken(connectionId: string): Promise<string | null> {
  const conn = await prisma.calendarConnection.findUnique({ where: { id: connectionId } });
  if (!conn || !conn.refreshToken) return null;

  try {
    // Before the vendor is asked: it may take a refresh key only once.
    assertCanSeal();
    const refreshToken = await openKey(conn, conn.refreshToken);
    let r: Response;
    if (conn.provider === "GOOGLE") {
      const clientId = await getServiceSecret("GOOGLE_CALENDAR_CLIENT_ID");
      const clientSecret = await getServiceSecret("GOOGLE_CALENDAR_CLIENT_SECRET");
      r = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId, client_secret: clientSecret,
          refresh_token: refreshToken, grant_type: "refresh_token",
        }),
      });
    } else {
      const clientId = await getServiceSecret("MICROSOFT_OAUTH_CLIENT_ID");
      const clientSecret = await getServiceSecret("MICROSOFT_OAUTH_CLIENT_SECRET");
      r = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId, client_secret: clientSecret,
          refresh_token: refreshToken, grant_type: "refresh_token",
        }),
      });
    }
    if (!r.ok) {
      logger.warn({ conn: connectionId, status: r.status }, "[calendarSync] refresh refused");
      // Only a refused grant: an outage ends by itself.
      if (r.status === 400 || r.status === 401) {
        await prisma.calendarConnection.update({
          where: { id: connectionId },
          data: { status: "ERROR", errorMessage: RECONNECT },
        });
      }
      return null;
    }
    const json = await r.json() as { access_token: string; expires_in: number; refresh_token?: string };
    await prisma.calendarConnection.update({
      where: { id: connectionId },
      data: {
        accessToken: sealToken(json.access_token),
        refreshToken: sealToken(json.refresh_token ?? refreshToken),
        tokenExpiresAt: new Date(Date.now() + (json.expires_in - 30) * 1000),
        status: "ACTIVE",
        errorMessage: null,
      },
    });
    return json.access_token;
  } catch (err) {
    logger.warn({ err: errorCode(err) }, "[calendarSync] refresh failed");
    return null;
  }
}

// ---------------------------------------------------------------------
// Busy times
// ---------------------------------------------------------------------

interface Range { start: Date; end: Date }

export async function listBusyForOrg(orgId: string, from: Date, to: Date): Promise<Range[]> {
  const conns = await prisma.calendarConnection.findMany({
    where: { organizationId: orgId, status: "ACTIVE" },
  });
  const all: Range[] = [];
  for (const conn of conns) {
    try {
      const ranges = await listBusyForConnection(conn.id, conn.provider as Provider, from, to);
      all.push(...ranges);
    } catch (err) {
      logger.warn(
        { err: errorCode(err), conn: conn.id },
        "[calendarSync] listBusy failed",
      );
    }
  }
  return all;
}

async function callWithRefresh(connectionId: string, doRequest: (token: string) => Promise<Response>): Promise<Response> {
  let conn = await prisma.calendarConnection.findUnique({ where: { id: connectionId } });
  if (!conn) throw new Error("connection_gone");
  let token = await openKey(conn, conn.accessToken);
  if (conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() < Date.now()) {
    const refreshed = await refreshAccessToken(connectionId);
    if (refreshed) token = refreshed;
  }
  let r = await doRequest(token);
  if (r.status === 401) {
    const refreshed = await refreshAccessToken(connectionId);
    if (refreshed) r = await doRequest(refreshed);
  }
  return r;
}

async function listBusyForConnection(connectionId: string, provider: Provider, from: Date, to: Date): Promise<Range[]> {
  if (provider === "GOOGLE") {
    const r = await callWithRefresh(connectionId, (token) =>
      fetch("https://www.googleapis.com/calendar/v3/freeBusy", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          timeMin: from.toISOString(),
          timeMax: to.toISOString(),
          items: [{ id: "primary" }],
        }),
      }),
    );
    if (!r.ok) return [];
    const json = await r.json() as { calendars?: Record<string, { busy?: Array<{ start: string; end: string }> }> };
    const busy = json.calendars?.["primary"]?.busy ?? [];
    return busy.map((b) => ({ start: new Date(b.start), end: new Date(b.end) }));
  }
  // OUTLOOK — Microsoft Graph getSchedule is heavyweight; use /me/calendar/calendarView.
  const params = new URLSearchParams({
    startDateTime: from.toISOString(),
    endDateTime: to.toISOString(),
    $select: "start,end,showAs",
    $top: "100",
  });
  const r = await callWithRefresh(connectionId, (token) =>
    fetch(`https://graph.microsoft.com/v1.0/me/calendarView?${params.toString()}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Prefer: 'outlook.timezone="UTC"',
      },
    }),
  );
  if (!r.ok) return [];
  const json = await r.json() as { value?: Array<{ start: { dateTime: string }; end: { dateTime: string }; showAs?: string }> };
  return (json.value ?? [])
    .filter((e) => e.showAs !== "free")
    .map((e) => ({
      start: new Date(`${e.start.dateTime}Z`),
      end: new Date(`${e.end.dateTime}Z`),
    }));
}

// ---------------------------------------------------------------------
// Booking sync
// ---------------------------------------------------------------------

export async function syncBookingToProvider(args: {
  organizationId: string;
  bookingId: string;
  startAt: Date;
  endAt: Date;
  summary: string;
  description?: string | null;
  attendeeEmail?: string | null;
}): Promise<void> {
  const conn = await prisma.calendarConnection.findFirst({
    where: { organizationId: args.organizationId, status: "ACTIVE" },
    orderBy: { createdAt: "asc" },
  });
  if (!conn) {
    await prisma.calendarBooking.update({
      where: { id: args.bookingId },
      data: { syncStatus: "PENDING", syncError: null },
    });
    return;
  }

  try {
    let externalId: string | null = null;
    if (conn.provider === "GOOGLE") {
      const r = await callWithRefresh(conn.id, (token) =>
        fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(conn.calendarId)}/events?sendUpdates=all`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            summary: args.summary,
            description: args.description ?? undefined,
            start: { dateTime: args.startAt.toISOString() },
            end: { dateTime: args.endAt.toISOString() },
            attendees: args.attendeeEmail ? [{ email: args.attendeeEmail }] : undefined,
          }),
        }),
      );
      if (!r.ok) throw new Error(`google_create:${r.status}`);
      const json = await r.json() as { id: string };
      externalId = json.id;
    } else {
      const r = await callWithRefresh(conn.id, (token) =>
        fetch("https://graph.microsoft.com/v1.0/me/events", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            subject: args.summary,
            body: { contentType: "Text", content: args.description ?? "" },
            start: { dateTime: args.startAt.toISOString().replace("Z", ""), timeZone: "UTC" },
            end: { dateTime: args.endAt.toISOString().replace("Z", ""), timeZone: "UTC" },
            attendees: args.attendeeEmail
              ? [{ emailAddress: { address: args.attendeeEmail }, type: "required" }]
              : [],
          }),
        }),
      );
      if (!r.ok) throw new Error(`outlook_create:${r.status}`);
      const json = await r.json() as { id: string };
      externalId = json.id;
    }

    await prisma.calendarBooking.update({
      where: { id: args.bookingId },
      data: {
        externalProvider: conn.provider,
        externalCalendarId: conn.calendarId,
        externalEventId: externalId,
        syncStatus: "SYNCED",
        syncError: null,
      },
    });
    await prisma.calendarConnection.update({
      where: { id: conn.id },
      data: { lastSyncedAt: new Date() },
    });
  } catch (err) {
    await prisma.calendarBooking.update({
      where: { id: args.bookingId },
      data: { syncStatus: "ERROR", syncError: errorCode(err) },
    });
    throw err;
  }
}

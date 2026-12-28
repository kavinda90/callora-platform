"use server";

import { revalidatePath } from "next/cache";
import { fetchWithAuth } from "@/lib/api";
import { keepConnectKey } from "@/lib/connectKey";

const BASE = "/ghl";

export async function getGhlConnection() {
  return fetchWithAuth(`${BASE}/connection`);
}

export async function startGhlConnect() {
  return keepConnectKey("ghl", await fetchWithAuth(`${BASE}/connect`, { method: "POST" }));
}

export async function patchGhlConnection(input: {
  syncContactsIn?: boolean;
  syncCallLogsOut?: boolean;
  syncBookingsOut?: boolean;
  defaultCalendarId?: string | null;
}) {
  const r = await fetchWithAuth(`${BASE}/connection`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  revalidatePath("/integrations/ghl");
  return r;
}

export async function deleteGhlConnection() {
  const r = await fetchWithAuth(`${BASE}/connection`, { method: "DELETE" });
  revalidatePath("/integrations/ghl");
  return r;
}

export async function listGhlCalendars() {
  return fetchWithAuth(`${BASE}/calendars`);
}

export async function listGhlSyncEvents() {
  return fetchWithAuth(`${BASE}/sync-events`);
}

export async function manualSyncContact(ghlContactId: string) {
  return fetchWithAuth(`${BASE}/sync/contacts/${encodeURIComponent(ghlContactId)}`, {
    method: "POST",
  });
}

// Wave G2 ---------------------------------------------------------------
export async function listGhlPipelines() {
  return fetchWithAuth(`${BASE}/pipelines`);
}

export async function listGhlCustomFields() {
  return fetchWithAuth(`${BASE}/custom-fields`);
}

export async function saveGhlFieldMap(input: {
  defaultPipelineId?: string | null;
  stageMap?: Record<string, string>;
  reverseStageMap?: Record<string, string>;
  contactFields?: Record<string, string>;
}) {
  const r = await fetchWithAuth(`${BASE}/field-map`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
  revalidatePath("/integrations/ghl");
  return r;
}

// Wave G3 ---------------------------------------------------------------
export async function bulkImportGhlContacts(input?: { startCursor?: string | null; maxPages?: number }) {
  return fetchWithAuth(`${BASE}/bulk-import`, {
    method: "POST",
    body: JSON.stringify(input ?? {}),
  });
}

export async function pushGhlCustomFields(contactId: string) {
  return fetchWithAuth(`${BASE}/sync/custom-fields/${contactId}`, { method: "POST" });
}

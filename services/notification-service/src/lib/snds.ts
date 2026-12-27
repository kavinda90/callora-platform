/**
 * Microsoft SNDS (Smart Network Data Services) client — Wave E.
 *
 * SNDS reports per-IP reputation (RED/YELLOW/GREEN), trap hits, and
 * complaint rates for traffic delivered to Outlook/Hotmail. Auth is a
 * single shared key tied to a list of registered IPs.
 *
 * The Resend pool runs on shared IPs we don't directly own — but we still
 * pull the SNDS data Resend exposes when registered, and surface
 * domain-level rollups by joining on the sender's domain.
 *
 * Endpoint format (CSV):
 *   https://sendersupport.olc.protection.outlook.com/snds/data.aspx?key=KEY
 *
 * Returns CSV: ip, dateRange, msgCount, filterResult, complaintRate,
 *              trapMessages, sampleHelo, sampleMailFrom, ...
 *
 * If `MICROSOFT_SNDS_KEY` is unset, all helpers return empty arrays and
 * the warmup worker treats that as "no SNDS data available".
 */

import { logger, describeVendorError } from "@callora/shared";
import { getServiceSecret } from "../config.js";

const SNDS_URL = "https://sendersupport.olc.protection.outlook.com/snds/data.aspx";

export interface SndsRow {
  ip: string;
  msgCount: number;
  filterResult: "RED" | "YELLOW" | "GREEN" | string;
  complaintRate?: number;
  trapMessages?: number;
}

export async function fetchSnds(): Promise<SndsRow[]> {
  let key: string;
  try {
    key = await getServiceSecret("MICROSOFT_SNDS_KEY");
  } catch {
    return [];
  }
  if (!key) return [];

  try {
    const res = await fetch(`${SNDS_URL}?key=${encodeURIComponent(key)}`);
    if (!res.ok) {
      logger.warn({ status: res.status }, "[snds] fetch failed");
      return [];
    }
    const csv = await res.text();
    return parseSndsCsv(csv);
  } catch (err) {
    logger.warn({ err: describeVendorError(err) }, "[snds] fetch errored");
    return [];
  }
}

function parseSndsCsv(csv: string): SndsRow[] {
  // SNDS data.aspx format (per-row, comma-sep):
  // ip, startDate, endDate, msgCount, filterResult, complaintRate,
  // trapHits, sampleHelo, sampleMailFrom, sampleSubject
  const out: SndsRow[] = [];
  for (const line of csv.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(",");
    if (cols.length < 5) continue;
    const ip = cols[0];
    const msgCount = Number(cols[3] || 0);
    const filterResult = cols[4] as SndsRow["filterResult"];
    const complaintRate = cols[5] ? Number(cols[5]) : undefined;
    const trapMessages = cols[6] ? Number(cols[6]) : undefined;
    out.push({ ip, msgCount, filterResult, complaintRate, trapMessages });
  }
  return out;
}

export interface SndsSummary {
  worstFilterResult: "RED" | "YELLOW" | "GREEN" | "UNKNOWN";
  totalTrapHits: number;
  highestComplaintRate: number;
  rows: SndsRow[];
}

/** Worst-of summary across all registered IPs. */
export function summarizeSnds(rows: SndsRow[]): SndsSummary {
  if (!rows.length) {
    return {
      worstFilterResult: "UNKNOWN",
      totalTrapHits: 0,
      highestComplaintRate: 0,
      rows: [],
    };
  }
  const order = ["RED", "YELLOW", "GREEN"] as const;
  let worst: SndsSummary["worstFilterResult"] = "GREEN";
  for (const o of order) {
    if (rows.some((r) => r.filterResult === o)) {
      worst = o;
      break;
    }
  }
  return {
    worstFilterResult: worst,
    totalTrapHits: rows.reduce((s, r) => s + (r.trapMessages ?? 0), 0),
    highestComplaintRate: rows.reduce(
      (s, r) => Math.max(s, r.complaintRate ?? 0),
      0,
    ),
    rows,
  };
}

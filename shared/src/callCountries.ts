/**
 * CAL-173 — the countries Callora calls (D-022): the US, Canada and Singapore, and
 * the calling hours of the last two. Those of the US are in `callWindow.ts`.
 *
 * Starting points, NOT legal advice; the lawyer has yet to confirm them.
 */

/** [from, to] as "HH:MM", in the local time of the person called. */
type Hours = [string, string];

export interface Region {
  /** The first one is shown to customers. A call must be allowed in all of them. */
  zones: string[];
  weekday: Hours;
  saturday: Hours;
  sunday: Hours;
}

// The strictest of what the sources say for live and for automated calls. The
// rules for telemarketing allow 9:00-21:30 and 10:00-18:00 at weekends.
const CANADA = { weekday: ["09:30", "20:00"], saturday: ["10:00", "17:00"], sunday: ["13:00", "17:00"] } satisfies Omit<Region, "zones">;

// The Do Not Call rules (PDPC guidelines of 2021) name no hours, so these are ours.
const SINGAPORE = { weekday: ["09:00", "20:00"], saturday: ["10:00", "18:00"], sunday: ["10:00", "18:00"] } satisfies Omit<Region, "zones">;

// BC, Alberta, Manitoba, the north-west of Ontario and the Northwest Territories keep
// summer time all year from 2026. A server's time zone data may not know that yet, so
// their winter offset is listed too ("Etc/GMT+7" is UTC-7).
const zones = (...list: string[]): Region => ({ zones: list, ...CANADA });

export const REGIONS: Record<string, Region> = {
  // Some places in BC keep Mountain time.
  BC: zones("America/Vancouver", "Etc/GMT+7", "America/Edmonton", "Etc/GMT+6"),
  AB: zones("America/Edmonton", "Etc/GMT+6"),
  SK: zones("America/Regina", "America/Edmonton"), // Lloydminster
  MB: zones("America/Winnipeg", "Etc/GMT+5"),
  ON: zones("America/Toronto"),
  ON_NORTHWEST: zones("America/Winnipeg", "Etc/GMT+5", "America/Toronto"),
  QC: zones("America/Toronto"),
  QC_EAST: zones("America/Toronto", "America/Halifax"), // Magdalen Islands
  NB: zones("America/Moncton"),
  NS: zones("America/Halifax"),
  PE: zones("America/Halifax"),
  NL: zones("America/St_Johns", "America/Goose_Bay"),
  // One area code for all three.
  YT: zones("America/Whitehorse", "America/Edmonton", "Etc/GMT+6", "America/Iqaluit"),
  NT: zones("America/Whitehorse", "America/Edmonton", "Etc/GMT+6", "America/Iqaluit"),
  NU: zones("America/Whitehorse", "America/Edmonton", "Etc/GMT+6", "America/Iqaluit"),
  SG: { zones: ["Asia/Singapore"], ...SINGAPORE },
};

// Also codes that are reserved, so that a new one is not taken for a US number.
const CANADIAN_AREA_CODES: Record<string, string> = {
  AB: "368 403 568 587 780 825",
  BC: "236 250 257 604 672 778",
  MB: "204 431 584",
  NB: "428 506",
  NL: "709 879",
  NS: "782 851 902",
  ON: "226 249 289 343 365 382 387 416 437 460 487 519 537 548 613 647 683 705 742 753 871 905 942",
  ON_NORTHWEST: "807",
  QC: "263 354 438 450 468 514 579 819 873",
  QC_EAST: "273 367 418 581",
  SK: "306 474 639",
  YT: "867",
};
const REGION_OF_AREA = new Map(
  Object.entries(CANADIAN_AREA_CODES).flatMap(([region, codes]) => codes.split(" ").map((code) => [code, region] as const)),
);

// Canada's codes without a place, and the other countries that share +1. The US
// territories are not here: they are called, with hours of their own.
const NOT_CALLED = new Set(
  ("600 622 633 638 644 655 677 688 " +
    "242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876").split(" "),
);

const SINGAPORE_NUMBER = /^\+65[3689]\d{7}$/;

export type CallCountry = "US" | "CA" | "SG";

/** Null: Callora doesn't call there. Needs a number as "+14155550100". */
export function callCountry(e164: string): CallCountry | null {
  if (SINGAPORE_NUMBER.test(e164)) return "SG";
  if (!/^\+1[2-9]\d{9}$/.test(e164)) return null;
  const area = e164.slice(2, 5);
  if (NOT_CALLED.has(area)) return null;
  return REGION_OF_AREA.has(area) ? "CA" : "US";
}

/** The region with hours of its own, or null: a US number or one that isn't called. */
export function regionOf(e164: string): string | null {
  const country = callCountry(e164);
  if (country === "SG") return "SG";
  return country === "CA" ? (REGION_OF_AREA.get(e164.slice(2, 5)) ?? null) : null;
}

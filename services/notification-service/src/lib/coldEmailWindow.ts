/**
 * Sending-window helpers — converts a ColdSequence's sendingDays /
 * sendingStartHour / sendingEndHour / defaultTimezone into "is now allowed"
 * + "next allowed time" answers.
 *
 * Uses Intl.DateTimeFormat with the IANA timezone to compute the local
 * weekday + hour for the recipient. Avoids pulling in moment-timezone.
 */

const WEEKDAY_TO_INT: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

interface LocalParts {
  weekday: number; // 1=Mon..7=Sun
  hour: number;    // 0..23
}

function localParts(at: Date, timezone: string): LocalParts {
  // en-US gives "Mon". Not `hour12: false`: Node 20 then calls midnight hour 24.
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const parts = fmt.formatToParts(at);
  const weekdayStr = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const hourStr = parts.find((p) => p.type === "hour")?.value ?? "9";
  return {
    weekday: WEEKDAY_TO_INT[weekdayStr] ?? 1,
    hour: parseInt(hourStr, 10),
  };
}

export interface WindowConfig {
  sendingDays: number[];
  sendingStartHour: number;
  sendingEndHour: number;
  defaultTimezone: string;
}

export function isWithinWindow(
  at: Date,
  cfg: WindowConfig,
  recipientTimezone?: string | null,
): boolean {
  const tz = recipientTimezone || cfg.defaultTimezone;
  let local: LocalParts;
  try {
    local = localParts(at, tz);
  } catch {
    local = localParts(at, "America/New_York");
  }
  if (!cfg.sendingDays.includes(local.weekday)) return false;
  return local.hour >= cfg.sendingStartHour && local.hour < cfg.sendingEndHour;
}

/**
 * Returns a Date in UTC representing the next moment (>= `from`) that falls
 * inside the configured window for `timezone`. If `from` is already inside
 * the window, returns `from`.
 */
export function nextWindowStart(
  from: Date,
  cfg: WindowConfig,
  recipientTimezone?: string | null,
): Date {
  const tz = recipientTimezone || cfg.defaultTimezone;
  if (isWithinWindow(from, cfg, tz)) return from;

  // Step forward in 30-min increments up to 8 days. Crude but cheap.
  const cursor = new Date(from);
  for (let i = 0; i < 8 * 24 * 2; i++) {
    cursor.setMinutes(cursor.getMinutes() + 30);
    if (isWithinWindow(cursor, cfg, tz)) return cursor;
  }
  return cursor;
}

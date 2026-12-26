import { getStaticWindow, inferStateFromAreaCode, isWithinAllowedWindow, nextAllowedWindow } from "@callora/shared";

/** Not now, but later: nothing was claimed or charged. */
export class OutsideCallingHoursError extends Error {
  readonly name = "OutsideCallingHoursError";
  constructor(
    readonly nextAt: Date,
    timezone: string,
  ) {
    const from = nextAt.toLocaleString("en-US", {
      timeZone: timezone,
      weekday: "long",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
    super(`It's outside calling hours for this number. You can call it from ${from}.`);
  }
}

/** CAL-090 — for every call that is really dialled, whoever asks for it. */
export function assertCallingHours(phone: string, leadState: string | null, now: Date = new Date()): void {
  // As the campaign worker decides it, so that both agree.
  const state = leadState ?? inferStateFromAreaCode(phone);
  if (isWithinAllowedWindow(state, now)) return;
  throw new OutsideCallingHoursError(nextAllowedWindow(state, now), getStaticWindow(state).timezone);
}

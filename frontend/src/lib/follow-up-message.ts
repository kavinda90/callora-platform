export interface FollowUpRun {
  processed?: number;
  outsideHours?: number;
  running?: boolean;
  stopped?: "cancelled" | "shutdown" | "blocked" | "quota" | "unavailable" | null;
}

const STOPPED: Record<NonNullable<FollowUpRun["stopped"]>, string> = {
  cancelled: "The rest was stopped because the campaign was cancelled.",
  shutdown: "The rest was interrupted. Please run it again in a minute.",
  blocked: "Your account can't make calls right now. Please check your billing.",
  quota: "You've reached your call limit.",
  unavailable: "Calling isn't available right now. Please try again later.",
};

const calls = (n: number) => `${n} call${n === 1 ? "" : "s"}`;

/** What to tell the user after "Run follow-ups". */
export function followUpMessage(run: FollowUpRun): { ok: boolean; text: string } {
  const parts = [`Started ${calls(run.processed ?? 0)}${run.running ? "; the rest are being started" : ""}.`];
  if (run.outsideHours) parts.push(`${calls(run.outsideHours)} must wait for calling hours. Run them again then.`);
  if (run.stopped) parts.push(STOPPED[run.stopped]);
  return { ok: !run.stopped, text: parts.join(" ") };
}

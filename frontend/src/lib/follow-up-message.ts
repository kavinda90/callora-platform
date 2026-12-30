export interface FollowUpRun {
  processed?: number;
  outsideHours?: number;
  notCalled?: number;
  running?: boolean;
  stopped?: "cancelled" | "shutdown" | "blocked" | "quota" | "unavailable" | "refused" | "not_set_up" | null;
}

const STOPPED: Record<NonNullable<FollowUpRun["stopped"]>, string> = {
  cancelled: "The rest was stopped because the campaign was cancelled.",
  shutdown: "The rest was interrupted. Please run it again in a minute.",
  blocked: "Your account can't make calls right now. Please check your billing.",
  quota: "You've reached your call limit.",
  unavailable: "Calling isn't available right now. Please try again later.",
  refused: "The rest was stopped because several calls in a row were refused. Those leads won't be called again. Check your leads' phone numbers and your AI caller's settings. If it happens again, contact us.",
  not_set_up: "Your company name or your AI caller's script is missing or unfinished. Complete it under Settings.",
};

const calls = (n: number) => `${n} call${n === 1 ? "" : "s"}`;

/** What to tell the user after "Run follow-ups". */
export function followUpMessage(run: FollowUpRun): { ok: boolean; text: string } {
  if (!run.processed && !run.outsideHours && !run.notCalled && !run.stopped && !run.running) {
    return { ok: true, text: "No calls to start right now." };
  }
  const parts = [`Started ${calls(run.processed ?? 0)}${run.running ? "; the rest are being started" : ""}.`];
  if (run.outsideHours) parts.push(`${calls(run.outsideHours)} must wait for calling hours. Run them again then.`);
  if (run.notCalled) {
    const n = run.notCalled;
    parts.push(`${n} lead${n === 1 ? " was" : "s were"} not called: refused, already being called, or your calling setup is incomplete.`);
  }
  if (run.stopped) parts.push(STOPPED[run.stopped]);
  return { ok: !run.stopped && !(run.notCalled && !run.processed), text: parts.join(" ") };
}

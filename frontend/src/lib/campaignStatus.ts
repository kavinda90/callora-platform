/** Whether a search or calls may be started for a campaign in this status. */
export function canStartWork(status: string): boolean {
  return ["DRAFT", "READY", "FAILED", "COMPLETED", "PAUSED_QUOTA", "STOPPED", "CANCELLED"].includes(status);
}

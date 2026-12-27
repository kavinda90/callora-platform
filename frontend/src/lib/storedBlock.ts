/**
 * The blocked screen to show when settings gave no answer (CAL-144). The stored
 * status also calls a half-deleted organisation overdue, so it counts only when the
 * deletion check says that there is no deletion.
 */
export function storedBlock(
  deletionKind: string | null,
  orgStatus: string | null | undefined
): "PAST_DUE" | "SUSPENDED" | null {
  if (deletionKind !== "open" && deletionKind !== "blocked") return null;
  return orgStatus === "PAST_DUE" || orgStatus === "SUSPENDED" ? orgStatus : null;
}

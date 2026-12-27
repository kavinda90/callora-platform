/** Why Callora paused a sequence or a campaign. Nothing if the customer did. */
export function PausedReason({ reason }: { reason?: string | null }) {
  if (!reason) return null;
  return (
    <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      {reason}
    </p>
  );
}

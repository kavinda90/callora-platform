import { TriangleAlert } from "lucide-react";
import DataPageClient from "./data-page-client";

/** Heading and controls, shared by /settings/data and the closed screen. */
export default function DataView({
  orgName,
  unfinished,
}: {
  orgName: string;
  unfinished?: boolean;
}) {
  return (
    <div className="mt-3 space-y-6">
      {unfinished ? (
        <div role="alert" className="rounded-2xl border border-amber-300 bg-amber-50 p-6 text-amber-950">
          <TriangleAlert aria-hidden className="h-6 w-6" />
          <h1 className="mt-2 text-2xl font-bold">Deletion is not finished</h1>
          <p className="mt-2 text-sm">
            Calling, emails and campaigns for your organisation are stopped, and
            everyone except admins is locked out. Nothing has been erased yet,
            and your subscription may not be cancelled yet.
          </p>
          <p className="mt-2 text-sm">
            Try again below to finish. You can&apos;t restart the organisation
            from here; if you no longer want to delete it, email{" "}
            <a className="font-medium underline" href="mailto:hello@callora.ai">
              hello@callora.ai
            </a>
            .
          </p>
        </div>
      ) : (
        <div>
          <h1 className="text-2xl font-bold text-ink-900">Your data</h1>
          <p className="mt-1 text-sm text-ink-700">
            Export your organisation&apos;s data, or delete the organisation.
            Both cover the whole organisation, not just your account.
          </p>
        </div>
      )}
      <DataPageClient orgName={orgName} unfinished={unfinished} />
    </div>
  );
}

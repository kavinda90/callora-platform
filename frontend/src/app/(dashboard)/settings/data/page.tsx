import Link from "next/link";
import { getDeletionState } from "@/app/actions/gdpr";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import DataView from "./data-view";

/**
 * /settings/data — export and deletion for the whole organisation (CAL-070).
 */
export default async function DataPage() {
  const state = await getDeletionState();

  if (state.kind === "open" || state.kind === "unfinished") {
    return <DataView orgName={state.name} unfinished={state.kind === "unfinished"} />;
  }

  const message = {
    "not-admin": "Only an admin of your organisation can export or delete its data.",
    blocked:
      "Export and deletion aren't available while a payment is overdue or the account is suspended. Settle the payment, or email hello@callora.ai.",
    closed: "This organisation is closed.",
    busy: "Too many requests. Wait a minute, then try again.",
    unavailable: "We couldn't load this page. Nothing has been changed.",
  }[state.kind];

  return (
    <Card extra="mt-3 p-6">
      <h1 className="text-2xl font-bold text-ink-900">Your data</h1>
      <p role="alert" className="mt-2 text-sm text-ink-700">
        {message}
      </p>
      {(state.kind === "unavailable" || state.kind === "busy") && (
        <Button asChild variant="outline" className="mt-4">
          <Link href="/settings/data">Try again</Link>
        </Button>
      )}
    </Card>
  );
}

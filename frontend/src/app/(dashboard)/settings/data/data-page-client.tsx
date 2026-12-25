"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { signOut } from "next-auth/react";
import { Download, Loader2, Trash2 } from "lucide-react";
import { exportMyData, deleteMyOrganization } from "@/app/actions/gdpr";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";

// A failure that leaves the deletion unfinished swaps the whole dashboard for
// the closed screen, which remounts this component. The message has to survive.
let carriedError: string | null = null;

const ERASED = [
  "Your users' names, email addresses and passwords",
  "Your contacts' names, phone numbers, email addresses and addresses",
  "Your leads' names, phone numbers, addresses and notes (except the phone numbers we keep, below)",
  "Call transcripts and call summaries",
  "Your organisation's name and AI caller settings",
];

const KEPT: [string, string][] = [
  [
    "Do-not-call list, blacklist, email suppressions and unsubscribes",
    "so people who opted out are not contacted again",
  ],
  [
    "Consent records, and the phone numbers of leads who gave consent or asked not to be called",
    "as proof of consent and opt-outs",
  ],
  [
    "Invoices, billing and usage records, and your saved payment card",
    "financial records",
  ],
  [
    "Audit log (including the reason you give) and email log",
    "a record of what was done and sent",
  ],
  ["The time, length and outcome of each call", "for counts and reports"],
];

const NOT_YET_ERASED = [
  "Campaigns, deals, tasks and notes are hidden, but their contents are kept",
  "Marketing, cold email and outreach campaigns, templates, recipient lists and replies",
  "Lead scores and enrichment, contact tags and call analysis",
  "Calendar bookings, availability, pricing and escalation settings, and webhook addresses and deliveries",
  "Call recordings and copies held by our calling provider",
  "Backup copies",
];

export default function DataPageClient({
  orgName,
  unfinished,
}: {
  orgName: string;
  unfinished?: boolean;
}) {
  const router = useRouter();
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [step, setStep] = useState<"closed" | "name" | "confirm">("closed");
  const [typedName, setTypedName] = useState("");
  const [reason, setReason] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(() => carriedError);
  const [done, setDone] = useState<"deleted" | "signed-out" | null>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    carriedError = null;
  }, []);

  const nameMatches = !!orgName.trim() && typedName.trim() === orgName.trim();

  async function onExport() {
    setExporting(true);
    setExportError(null);
    try {
      const r = await exportMyData();
      if (!r.success || !r.bundle) {
        setExportError(r.error ?? "We couldn't prepare the export. Please try again.");
        return;
      }
      const blob = new Blob([JSON.stringify(r.bundle, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `callora-export-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setExportError("We couldn't prepare the export. Please try again.");
    } finally {
      setExporting(false);
    }
  }

  function open() {
    setTypedName("");
    setDeleteError(null);
    setStep("name");
  }

  async function onDelete() {
    // The ref blocks a second click before the disabled state has rendered.
    if (!nameMatches || inFlight.current) return;
    inFlight.current = true;
    setDeleting(true);
    setDeleteError(null);
    try {
      const r = await deleteMyOrganization({ typedOrgName: typedName, reason });
      if (r.success || r.signedOut) {
        // Stays locked: there is nothing left to send.
        setDone(r.success ? "deleted" : "signed-out");
        await signOut({
          callbackUrl: r.success ? "/login?reason=organisation-deleted" : "/login",
        });
        return;
      }
      const error = r.error ?? "Deletion did not finish. Please try again.";
      setDeleteError(error);
      setStep("closed");
      if (r.unfinished) {
        carriedError = error;
        router.refresh();
      }
    } catch {
      setDeleteError(
        "We didn't get an answer, so the deletion may or may not have finished. Reload this page to check."
      );
      setStep("closed");
    }
    inFlight.current = false;
    setDeleting(false);
  }

  if (done) {
    return (
      <Card extra="p-6">
        <p role="status" className="flex items-center gap-2 text-sm font-medium text-ink-900">
          <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
          {done === "deleted"
            ? "Your organisation has been deleted. Signing you out…"
            : "Your session has ended. Signing you out…"}
        </p>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <Card extra="p-6">
        <h2 className="text-lg font-semibold text-ink-900">Export my data</h2>
        <p className="mt-2 text-sm text-ink-700">
          A JSON copy of your users, campaigns, leads, contacts, deals, tasks,
          notes, calls, email log, blacklist and billing history. It does not
          include everything we hold, and call transcripts are cut off after
          5,000 characters. Export before you delete.
        </p>
        <Button variant="outline" className="mt-4" onClick={onExport} disabled={exporting}>
          <Download aria-hidden />
          {exporting ? "Preparing export…" : "Export my data"}
        </Button>
        {exportError && (
          <p role="alert" className="mt-3 text-sm text-red-700">
            {exportError}
          </p>
        )}
      </Card>

      <Card extra="border-red-300 p-6">
        <h2 className="text-lg font-semibold text-red-700">Delete my organisation</h2>
        <p className="mt-2 text-sm text-ink-900">
          <strong>This cannot be undone.</strong> There is no waiting period and
          we can&apos;t bring the erased data back.
        </p>

        <Section title="What happens">
          <li>
            Campaigns, calls, emails, automations and webhooks are stopped. A
            call already in progress is not hung up, and a message already on
            its way may still arrive.
          </li>
          <li>Your subscription, if you have one, is cancelled.</li>
          <li>
            Nothing is refunded automatically, including unused credit or a
            payment made just before deletion.
          </li>
          <li>Everyone in your organisation is signed out and can&apos;t sign in again.</li>
          <li>API keys, Zapier, GoHighLevel and calendar connections stop working.</li>
          <li>
            If it stops halfway, your organisation stays stopped and only admins
            can come back here to finish.
          </li>
        </Section>

        <Section title="What is erased for good">
          {ERASED.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </Section>

        <Section title="What we keep, and why">
          {KEPT.map(([what, why]) => (
            <li key={what}>
              {what}: {why}.
            </li>
          ))}
        </Section>
        <p className="mt-2 text-sm text-ink-700">
          We have not yet set how long opt-outs, consent records, invoices and
          logs are kept. Until then they are not deleted.
        </p>

        <Section title="What this does not erase yet">
          {NOT_YET_ERASED.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </Section>
        <p className="mt-2 text-sm text-ink-700">
          Data already copied to your own GoHighLevel account or calendar stays
          there.
        </p>

        {deleteError && (
          <p role="alert" className="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
            {deleteError}
          </p>
        )}
        <Button variant="destructive" className="mt-4" onClick={open} disabled={deleting}>
          <Trash2 aria-hidden />
          {unfinished ? "Try deletion again" : "Delete my organisation"}
        </Button>
      </Card>

      <Sheet
        open={step !== "closed"}
        onOpenChange={(isOpen) => {
          if (!isOpen && !inFlight.current) setStep("closed");
        }}
      >
        <SheetContent side="right" className="overflow-y-auto">
          {step === "name" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (nameMatches) setStep("confirm");
              }}
            >
              <SheetHeader>
                <SheetTitle>Delete your organisation</SheetTitle>
                <SheetDescription>
                  Type the organisation&apos;s name exactly to continue.
                </SheetDescription>
              </SheetHeader>
              <p className="mt-4 select-all whitespace-pre-wrap break-words rounded-md bg-ink-100 px-3 py-2 font-mono text-sm text-ink-900">
                {orgName}
              </p>
              <Label htmlFor="delete-org-name" className="mt-4 block">
                Organisation name
              </Label>
              <Input
                id="delete-org-name"
                className="mt-1.5"
                autoComplete="off"
                value={typedName}
                onChange={(e) => setTypedName(e.target.value)}
              />
              <Label htmlFor="delete-reason" className="mt-4 block">
                Reason (optional, kept in our audit log)
              </Label>
              <textarea
                id="delete-reason"
                rows={3}
                maxLength={500}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className="mt-1.5 w-full rounded-md border border-input px-3 py-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <div className="mt-6 flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={() => setStep("closed")}>
                  Cancel
                </Button>
                <Button type="submit" variant="destructive" disabled={!nameMatches}>
                  Continue
                </Button>
              </div>
            </form>
          )}
          {step === "confirm" && (
            <div>
              <SheetHeader>
                <SheetTitle>Are you sure?</SheetTitle>
                <SheetDescription>
                  This deletes {orgName} for good. It cannot be undone.
                </SheetDescription>
              </SheetHeader>
              <div className="mt-6 flex justify-end gap-2">
                <Button variant="outline" onClick={() => setStep("name")} disabled={deleting}>
                  Go back
                </Button>
                <Button variant="destructive" onClick={onDelete} disabled={deleting}>
                  {deleting && <Loader2 aria-hidden className="animate-spin" />}
                  {deleting ? "Deleting…" : "Delete permanently"}
                </Button>
              </div>
              {deleting && (
                <p role="status" className="mt-3 text-sm text-ink-700">
                  This can take a few minutes. Keep this page open.
                </p>
              )}
            </div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <>
      <h3 className="mt-5 text-sm font-semibold text-ink-900">{title}</h3>
      <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-ink-700">{children}</ul>
    </>
  );
}

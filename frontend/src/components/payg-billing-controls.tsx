"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { unstable_rethrow, useRouter } from "next/navigation";
import {
  addCredits,
  getTopupScope,
  type CreditsSummary,
} from "@/app/actions/billing";
import { ConfirmationModal } from "@/components/confirmation-modal";
import { Button } from "@/components/ui/button";
import {
  NOT_SENT,
  UNKNOWN_OUTCOME,
  dollarsShort,
  payTopup,
  readTopup,
  type TopupReport,
} from "@/lib/topupKey";

const TOPUP_CENTS = 2500;

interface Props {
  credits: CreditsSummary;
}

/**
 * Phase 5 Agent M7 — interactive PAYG controls for the /billing page.
 *
 * Server component renders the read-only summary; this client island wraps
 * the "Add credits" button and its messages. All mutations go through Server Actions.
 */
export default function PaygBillingControls({ credits }: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const [showTopUpConfirm, setShowTopUpConfirm] = useState(false);
  const [topUpNote, setTopUpNote] = useState<{ text: string; ok: boolean } | null>(null);
  const [topUpCents, setTopUpCents] = useState(TOPUP_CENTS);
  const [unfinished, setUnfinished] = useState(false);
  const paying = useRef(false);

  // A reload keeps an unfinished attempt, and the button has to say so.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const scope = await getTopupScope();
        const attempt = scope ? readTopup(scope) : null;
        if (cancelled || !attempt) return;
        setTopUpCents(attempt.amountCents);
        setUnfinished(true);
      } catch (err) {
        unstable_rethrow(err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const showReport = (report: TopupReport) => {
    setTopUpCents(report.amountCents);
    setUnfinished(report.unfinished);
    setTopUpNote(
      report.message ? { text: report.message, ok: report.status === "succeeded" } : null
    );
  };

  const handleTopUp = () => {
    if (paying.current) return;
    paying.current = true;
    setTopUpNote(null);
    startTransition(async () => {
      let scope: string | null = null;
      try {
        scope = await getTopupScope();
        if (!scope) {
          setTopUpNote({ text: "Please sign in again.", ok: false });
          return;
        }
        showReport(
          await payTopup({ scope, shownCents: topUpCents, checking: unfinished, send: addCredits })
        );
        router.refresh();
      } catch (err) {
        unstable_rethrow(err);
        // A stored key stays, so the next press checks the same attempt.
        setUnfinished(scope !== null && readTopup(scope) !== null);
        setTopUpNote({ text: scope ? UNKNOWN_OUTCOME : NOT_SENT, ok: false });
      } finally {
        paying.current = false;
        setShowTopUpConfirm(false);
      }
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-3 items-center">
        <Button
          type="button"
          onClick={() => setShowTopUpConfirm(true)}
          disabled={pending || !credits.hasPaymentMethod}
          title={
            credits.hasPaymentMethod
              ? `Add ${dollarsShort(topUpCents)} to your credit balance`
              : "Add a payment method first"
          }
        >
          {unfinished ? `Check ${dollarsShort(topUpCents)} payment` : `Add ${dollarsShort(topUpCents)}`}
        </Button>
        {!credits.hasPaymentMethod && (
          <span className="text-xs text-amber-700">
            Top-ups need a saved card, and none is saved for them yet.
          </span>
        )}
      </div>

      {topUpNote && (
        <p
          role={topUpNote.ok ? "status" : "alert"}
          className={`text-sm ${topUpNote.ok ? "text-emerald-700" : "text-red-700"}`}
        >
          {topUpNote.text}
        </p>
      )}

      <ConfirmationModal
        isOpen={showTopUpConfirm}
        onClose={() => setShowTopUpConfirm(false)}
        onConfirm={handleTopUp}
        title={
          unfinished
            ? `Check your ${dollarsShort(topUpCents)} payment?`
            : `Add ${dollarsShort(topUpCents)} in credits?`
        }
        message={
          unfinished
            ? `We'll check your earlier payment. If it didn't go through, your card is charged ${dollarsShort(topUpCents)} now. You won't be charged twice.`
            : `We'll charge your card on file ${dollarsShort(topUpCents)} and add it to your balance.`
        }
        confirmText={unfinished ? "Check payment" : `Charge ${dollarsShort(topUpCents)}`}
        isLoading={pending}
      />
    </div>
  );
}

"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { unstable_rethrow, useRouter } from "next/navigation";
import {
  addCredits,
  getTopupScope,
  updateAutoRecharge,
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
 * the "Add credits" CTA, the auto-recharge settings panel, and inline
 * error messages. All mutations go through Server Actions.
 */
export default function PaygBillingControls({ credits }: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const [showTopUpConfirm, setShowTopUpConfirm] = useState(false);
  const [topUpNote, setTopUpNote] = useState<{ text: string; ok: boolean } | null>(null);
  const [topUpCents, setTopUpCents] = useState(TOPUP_CENTS);
  const [unfinished, setUnfinished] = useState(false);
  const paying = useRef(false);

  const [showSettings, setShowSettings] = useState(false);
  const [enabled, setEnabled] = useState(credits.autoRechargeEnabled);
  const [thresholdDollars, setThresholdDollars] = useState(
    String(Math.round(credits.autoRechargeThresholdCents / 100))
  );
  const [amountDollars, setAmountDollars] = useState(
    String(Math.round(credits.autoRechargeAmountCents / 100))
  );
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsSavedAt, setSettingsSavedAt] = useState<string | null>(null);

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

  const handleSaveSettings = () => {
    setSettingsError(null);
    const tCents = Math.round(Number(thresholdDollars) * 100);
    const aCents = Math.round(Number(amountDollars) * 100);
    if (!Number.isFinite(tCents) || tCents < 500 || tCents > 10_000) {
      setSettingsError("Threshold must be between $5 and $100");
      return;
    }
    if (!Number.isFinite(aCents) || aCents < 2500 || aCents > 50_000) {
      setSettingsError("Top-up amount must be between $25 and $500");
      return;
    }
    startTransition(async () => {
      const r = await updateAutoRecharge({
        enabled,
        thresholdCents: tCents,
        amountCents: aCents,
      });
      if (!r.ok) {
        setSettingsError(r.error ?? "Update failed");
        return;
      }
      setSettingsSavedAt(new Date().toLocaleTimeString());
      router.refresh();
    });
  };

  const autoRechargeLabel = credits.autoRechargeEnabled
    ? `Auto-recharge: ON ($${(credits.autoRechargeAmountCents / 100).toFixed(0)} when below $${(credits.autoRechargeThresholdCents / 100).toFixed(0)})`
    : "Auto-recharge: OFF";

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
        <Button
          type="button"
          onClick={() => setShowSettings((s) => !s)}
          variant="outline"
        >
          {autoRechargeLabel}
        </Button>
        {!credits.hasPaymentMethod && (
          <span className="text-xs text-amber-400">
            No payment method on file. Add one from Onboarding to enable top-ups.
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

      {showSettings && (
        <div className="rounded-xl border border-ink-700 bg-ink-900/60 p-4 space-y-3 max-w-xl">
          <h3 className="text-lg font-semibold">Auto-recharge settings</h3>
          <p className="text-xs text-ink-400">
            When your balance drops below the threshold, we&apos;ll
            automatically charge your card for the top-up amount.
          </p>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            Enable auto-recharge
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="text-xs text-ink-400 block">
              Threshold ($)
              <input
                type="number"
                min={5}
                max={100}
                value={thresholdDollars}
                onChange={(e) => setThresholdDollars(e.target.value)}
                disabled={!enabled}
                className="block w-full mt-1 bg-ink-900 border border-ink-700 rounded p-2 text-sm disabled:opacity-50"
              />
            </label>
            <label className="text-xs text-ink-400 block">
              Top-up amount ($)
              <input
                type="number"
                min={25}
                max={500}
                step={5}
                value={amountDollars}
                onChange={(e) => setAmountDollars(e.target.value)}
                disabled={!enabled}
                className="block w-full mt-1 bg-ink-900 border border-ink-700 rounded p-2 text-sm disabled:opacity-50"
              />
            </label>
          </div>
          <Button
            type="button"
            onClick={handleSaveSettings}
            disabled={pending}
            size="sm"
            className="bg-emerald-600 hover:bg-emerald-500"
          >
            {pending ? "Saving..." : "Save settings"}
          </Button>
          {settingsError && <p className="text-sm text-red-400">{settingsError}</p>}
          {settingsSavedAt && (
            <p className="text-xs text-emerald-400">Saved at {settingsSavedAt}</p>
          )}
        </div>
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

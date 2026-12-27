"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { unstable_rethrow } from "next/navigation";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import { getStripe } from "@/lib/stripe";
import {
 attachPaymentMethod,
 createSetupIntent,
 startProvisioning,
} from "@/app/actions/onboarding";
import { addCredits, getTopupScope } from "@/app/actions/billing";
import { NOT_SENT, UNKNOWN_OUTCOME, dollarsShort, payTopup, readTopup } from "@/lib/topupKey";
import { Button } from "@/components/ui/button";

/**
 * Phase 5 Agent M6 — Step 1: payment method + first $25 top-up.
 *
 * Flow:
 * 1. mount -> create SetupIntent on the server, get clientSecret
 * 2. user fills -> stripe.confirmSetup() returns paymentMethodId
 * 3. server -> attach as default + charge first $25 (once per organisation)
 * 4. server -> kick off provisioning orchestrator
 * 5. client -> advance the wizard to Step 2
 */

const TOPUP_CENTS = 2500;

export default function PaymentStep({ onComplete }: { onComplete: () => void }) {
 const [clientSecret, setClientSecret] = useState<string | null>(null);
 const [error, setError] = useState<string | null>(null);
 const [loadFailed, setLoadFailed] = useState(false);
 // Set when a payment was declined: the next card needs a new SetupIntent.
 const [declined, setDeclined] = useState<string | null>(null);
 const [round, setRound] = useState(0);

 function startOver(message: string | null) {
 setDeclined(message);
 setClientSecret(null);
 setRound((n) => n + 1);
 }

 useEffect(() => {
 let cancelled = false;
 (async () => {
 try {
 const { clientSecret } = await createSetupIntent();
 if (!cancelled) setClientSecret(clientSecret);
 } catch (err) {
 if (!cancelled) {
 setError(
 err instanceof Error
 ? err.message
 : "Could not start payment setup. Please try again."
 );
 setLoadFailed(true);
 }
 }
 })();
 return () => {
 cancelled = true;
 };
 }, [round]);

 if (loadFailed) {
 return (
 <div className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-[13px] text-red-700">
 {error ?? "Payment setup failed. Please refresh and try again."}
 </div>
 );
 }

 if (!clientSecret) {
 return (
 <div className="flex items-center gap-3 text-[13px] text-ink-500">
 <Spinner /> Preparing secure payment form…
 </div>
 );
 }

 let stripePromise: ReturnType<typeof getStripe>;
 try {
 stripePromise = getStripe();
 } catch (err) {
 return (
 <div className="rounded-xl bg-red-100 px-4 py-3 text-sm text-red-600 ">
 {err instanceof Error ? err.message : "Payment system unavailable."}
 </div>
 );
 }

 return (
 <Elements key={clientSecret} stripe={stripePromise} options={{ clientSecret }}>
 <PaymentForm onComplete={onComplete} initialError={declined} onNewCard={startOver} />
 </Elements>
 );
}

function PaymentForm({
 onComplete,
 initialError,
 onNewCard,
}: {
 onComplete: () => void;
 initialError: string | null;
 onNewCard: (message: string | null) => void;
}) {
 const stripe = useStripe();
 const elements = useElements();
 const [error, setError] = useState<string | null>(initialError);
 const [cardSaved, setCardSaved] = useState(false);
 /** Confirmed with Stripe, maybe not yet saved with us. */
 const confirmedMethod = useRef<string | null>(null);
 const [paid, setPaid] = useState(false);
 const [amountCents, setAmountCents] = useState(TOPUP_CENTS);
 const [unfinished, setUnfinished] = useState(false);
 const inFlight = useRef(false);
 const [stage, setStage] = useState<
 "idle" | "confirming" | "charging" | "provisioning" | "done"
 >("idle");
 const [pending, startTransition] = useTransition();

 // A reload keeps an unfinished attempt, and the button has to say so.
 useEffect(() => {
 let cancelled = false;
 (async () => {
 try {
 const scope = await getTopupScope();
 const attempt = scope ? readTopup(scope) : null;
 if (cancelled || !attempt) return;
 setAmountCents(attempt.amountCents);
 setUnfinished(true);
 } catch (err) {
 unstable_rethrow(err);
 }
 })();
 return () => {
 cancelled = true;
 };
 }, []);

 /** Saves the card once. A confirmed SetupIntent can't be confirmed again. */
 async function saveCard(): Promise<boolean> {
 if (cardSaved) return true;
 if (!stripe || !elements) return false;

 setStage("confirming");
 if (confirmedMethod.current) {
 await attachPaymentMethod(confirmedMethod.current);
 setCardSaved(true);
 return true;
 }
 const { error: confirmErr, setupIntent } = await stripe.confirmSetup({
 elements,
 confirmParams: { return_url: window.location.href },
 redirect: "if_required",
 });

 if (confirmErr) {
 setError(confirmErr.message ?? "Could not confirm your card.");
 return false;
 }

 const paymentMethodId = setupIntent?.payment_method;
 if (typeof paymentMethodId !== "string") {
 setError("Could not retrieve payment method. Please try again.");
 return false;
 }

 confirmedMethod.current = paymentMethodId;
 await attachPaymentMethod(paymentMethodId);
 setCardSaved(true);
 return true;
 }

 /** True once the money is in. */
 async function charge(): Promise<boolean> {
 if (paid) return true;
 setStage("charging");
 let scope: string | null = null;
 try {
 scope = await getTopupScope();
 if (!scope) {
 setError("Please sign in again.");
 return false;
 }
 const report = await payTopup({
 scope,
 shownCents: amountCents,
 checking: unfinished,
 firstTopUp: true,
 send: addCredits,
 });
 setAmountCents(report.amountCents);
 setUnfinished(report.unfinished);
 if (report.status === "succeeded") {
 setPaid(true);
 return true;
 }
 if (report.status === "declined") onNewCard(report.message);
 else setError(report.message);
 } catch (err) {
 unstable_rethrow(err);
 // A stored key stays, so the next press checks the same attempt.
 setUnfinished(scope !== null && readTopup(scope) !== null);
 setError(scope ? UNKNOWN_OUTCOME : NOT_SENT);
 }
 return false;
 }

 function handleSubmit(e: React.FormEvent) {
 e.preventDefault();
 if (inFlight.current) return;
 inFlight.current = true;
 setError(null);

 startTransition(async () => {
 let charged = paid;
 try {
 // An earlier payment comes first: it has its own card.
 if (!charged && !unfinished && !(await saveCard())) return;
 charged = await charge();
 if (!charged) return;
 setStage("provisioning");
 await startProvisioning();
 setStage("done");
 onComplete();
 } catch (err) {
 unstable_rethrow(err);
 setError(
 charged
 ? "Your payment went through, but we couldn't start your account setup. Press the button to try again. You won't be charged again."
 : "We couldn't save your card. Please try again or use a different one."
 );
 } finally {
 inFlight.current = false;
 setStage((current) => (current === "done" ? current : "idle"));
 }
 });
 }

 const busy =
 stage === "confirming" ||
 stage === "charging" ||
 stage === "provisioning" ||
 pending;

 const buttonLabel =
 stage === "confirming"
 ? "Verifying card…"
 : stage === "charging"
 ? unfinished
 ? "Checking payment…"
 : `Charging ${dollarsShort(amountCents)}…`
 : stage === "provisioning"
 ? "Activating account…"
 : paid
 ? "Continue"
 : unfinished
 ? `Check ${dollarsShort(amountCents)} payment`
 : `Add ${dollarsShort(amountCents)} in credits`;

 return (
 <form onSubmit={handleSubmit} className="space-y-5">
 <p className="text-[14px] leading-relaxed text-ink-600">
 We charge a one-time <strong className="text-ink-900">$25</strong> to
 seed your call credits. Every call, lead-discovery search, and email
 send is deducted from this balance. Pause or refill any time.
 </p>

 {cardSaved ? (
 <div className="flex items-center justify-between rounded-md border border-ink-200 bg-white p-4 text-[14px] text-ink-600">
 Your card is saved.
 {!paid ? (
 <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => onNewCard(null)}>
 Use a different card
 </Button>
 ) : null}
 </div>
 ) : unfinished ? (
 <div className="rounded-md border border-ink-200 bg-white p-4 text-[14px] text-ink-600">
 We don&apos;t know yet whether your last payment went through. Check it first.
 </div>
 ) : (
 <div className="rounded-md border border-ink-200 bg-white p-4">
 <PaymentElement />
 </div>
 )}

 {error ? (
 <div className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-[13px] text-red-700">
 {error}
 </div>
 ) : null}

 <Button
 type="submit"
 disabled={(!stripe && !cardSaved && !unfinished) || busy}
 size="lg"
 className="w-full"
 >
 {busy ? <Spinner /> : null}
 {buttonLabel}
 {!busy ? <span aria-hidden>→</span> : null}
 </Button>

 <p
 className="text-center font-mono uppercase text-ink-400"
 style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
 >
 Payments processed securely by Stripe. We never store your card.
 </p>
 </form>
 );
}

function Spinner() {
 return (
 <svg className="h-4 w-4 animate-spin" fill="none" viewBox="0 0 24 24">
 <circle
 className="opacity-25"
 cx="12"
 cy="12"
 r="10"
 stroke="currentColor"
 strokeWidth="4"
 />
 <path
 className="opacity-75"
 fill="currentColor"
 d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
 />
 </svg>
 );
}

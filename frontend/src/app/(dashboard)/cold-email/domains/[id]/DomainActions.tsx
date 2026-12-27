"use client";
import { useState, useTransition } from "react";
import { useRouter, unstable_rethrow } from "next/navigation";
import {
 verifyColdDomain,
 deleteColdDomain,
 addColdSender,
 type ColdDomainVerifyResult,
} from "@/app/actions/cold-email";
import { Button } from "@/components/ui/button";
import { ConfirmationModal } from "@/components/confirmation-modal";

type Outcome = Extract<ColdDomainVerifyResult, { outcome: string }>["outcome"];

const OUTCOME_MESSAGES: Record<Outcome, string> = {
 verified: "Verified. Your DNS records are in place.",
 waiting: "Still waiting for your DNS records. DNS changes can take time. We also check once a day.",
 gone: "Our email provider no longer has this domain, so nothing can be sent from it. Please contact Callora support.",
 cooldown: "We checked your DNS records. This domain is still cooling down, so nothing is sent from it yet.",
 suspended: "We checked your DNS records. This domain is still suspended.",
};

const DELETE_FAILED = "We couldn't delete this domain. Please try again in a few minutes.";
const VERIFY_FAILED = "We couldn't check this domain. Please try again in a few minutes.";

export default function DomainActions({ domainId, domain }: { domainId: string; domain: string }) {
 const router = useRouter();
 const [pending, start] = useTransition();
 const [msg, setMsg] = useState<{ text: string; failed?: boolean } | null>(null);
 const [show, setShow] = useState(false);
 const [confirming, setConfirming] = useState(false);

 function onDelete() {
 setMsg(null);
 start(async () => {
 try {
 const { explanation } = await deleteColdDomain(domainId);
 setConfirming(false);
 if (explanation) setMsg({ text: explanation, failed: true });
 else router.push("/cold-email/domains");
 } catch (err) {
 unstable_rethrow(err);
 setConfirming(false);
 setMsg({ text: DELETE_FAILED, failed: true });
 }
 });
 }

 function onVerify() {
 setMsg(null);
 start(async () => {
 try {
 const r = await verifyColdDomain(domainId);
 if (r.explanation !== undefined) {
 setMsg({ text: r.explanation, failed: true });
 return;
 }
 setMsg({ text: OUTCOME_MESSAGES[r.outcome] });
 router.refresh();
 } catch (err) {
 unstable_rethrow(err);
 setMsg({ text: VERIFY_FAILED, failed: true });
 }
 });
 }

 return (
 <div className="space-y-3">
 <div className="flex gap-2">
 <Button
 onClick={onVerify}
 disabled={pending}
 variant="outline"
 size="sm"
 >
 {pending ? "Verifying…" : "Verify DNS"}
 </Button>
 <Button
 onClick={() => setShow((v) => !v)}
 variant="outline"
 size="sm"
 >
 {show ? "Cancel" : "Add Sender"}
 </Button>
 <Button onClick={() => setConfirming(true)} disabled={pending} variant="outline" size="sm">
 Delete domain
 </Button>
 </div>
 <ConfirmationModal
 isOpen={confirming}
 onClose={() => setConfirming(false)}
 onConfirm={onDelete}
 title={`Delete ${domain}?`}
 message="Its mailboxes are deleted too. To use it again, you have to register it and publish new DNS records."
 confirmText="Delete domain"
 isLoading={pending}
 danger
 />
 {msg && (
 <div role="status" className={`text-xs ${msg.failed ? "text-red-600" : "text-zinc-500"}`}>
 {msg.text}
 </div>
 )}
 {show && <SenderForm domainId={domainId} onDone={() => { setShow(false); router.refresh(); }} />}
 </div>
 );
}

function SenderForm({ domainId, onDone }: { domainId: string; onDone: () => void }) {
 const [fromEmail, setFromEmail] = useState("");
 const [fromName, setFromName] = useState("");
 const [replyToEmail, setReplyToEmail] = useState("");
 const [dailyCap, setDailyCap] = useState(50);
 const [submitting, setSubmitting] = useState(false);
 const [error, setError] = useState<string | null>(null);

 async function onSubmit(e: React.FormEvent) {
 e.preventDefault();
 setError(null);
 setSubmitting(true);
 try {
 await addColdSender(domainId, {
 fromEmail: fromEmail.trim().toLowerCase(),
 fromName: fromName.trim(),
 replyToEmail: replyToEmail.trim() || null,
 dailyCap,
 });
 onDone();
 } catch (err) {
 setError((err as Error).message);
 } finally {
 setSubmitting(false);
 }
 }

 return (
 <form onSubmit={onSubmit} className="rounded-lg border border-zinc-200 p-4 space-y-3 max-w-xl">
 <div className="grid grid-cols-2 gap-3">
 <label className="block text-sm">
 <span>From email</span>
 <input value={fromEmail} onChange={(e) => setFromEmail(e.target.value)} required placeholder="john@your-domain.com" className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1" />
 </label>
 <label className="block text-sm">
 <span>From name</span>
 <input value={fromName} onChange={(e) => setFromName(e.target.value)} required placeholder="John from Acme" className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1" />
 </label>
 <label className="block text-sm">
 <span>Reply-To (optional)</span>
 <input value={replyToEmail} onChange={(e) => setReplyToEmail(e.target.value)} placeholder="replies@your-domain.com" className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1" />
 </label>
 <label className="block text-sm">
 <span>Daily cap</span>
 <input type="number" min={1} max={500} value={dailyCap} onChange={(e) => setDailyCap(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1" />
 </label>
 </div>
 {error && <div className="text-xs text-red-500">{error}</div>}
 <Button type="submit" disabled={submitting} size="sm">
 {submitting ? "Adding…" : "Add Sender"}
 </Button>
 </form>
 );
}

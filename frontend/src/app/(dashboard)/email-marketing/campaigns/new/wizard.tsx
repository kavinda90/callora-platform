"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useToast } from "@/components/ui/toast";
import {
 createCampaign,
 updateCampaign,
 sendCampaign,
 scheduleCampaign,
 sendTestEmail,
 getTemplate,
} from "@/app/actions/email-marketing";
import { Button } from "@/components/ui/button";

const MERGE_TAGS = ["{{firstName}}", "{{lastName}}", "{{company}}", "{{email}}"];

const setupSchema = z.object({
 name: z.string().min(1, "Required").max(200),
 fromName: z.string().min(1, "Required").max(200),
 fromEmail: z.string().email("Invalid email"),
 replyTo: z
 .string()
 .email("Invalid email")
 .optional()
 .or(z.literal("")),
 subject: z.string().min(1, "Required").max(998),
 previewText: z.string().max(500).optional(),
});

type SetupValues = z.infer<typeof setupSchema>;

interface List {
 id: string;
 name: string;
 description?: string | null;
 memberCount?: number;
}

interface TemplateInList {
 id: string;
 name: string;
}

interface Template extends TemplateInList {
 htmlBody: string;
 textBody?: string | null;
}

/** A saved campaign to change, as the API gives it. */
export interface SavedCampaign {
 id: string;
 status: string;
 name: string;
 subject: string;
 previewText: string | null;
 htmlBody: string;
 textBody: string | null;
 fromName: string;
 fromEmail: string;
 replyTo: string | null;
 recipientLists: { listId: string; list: { deletedAt: string | null } }[];
}

interface Props {
 lists: List[];
 templates: TemplateInList[];
 campaign?: SavedCampaign;
}

type Step = 1 | 2 | 3;
/** "save" is for a saved campaign: nothing is sent, and a set date stays. */
type SendMode = "now" | "schedule" | "save";

interface DraftState {
 campaignId: string | null;
 setup: SetupValues | null;
 htmlBody: string;
 textBody: string;
 selectedListIds: string[];
 scheduledAt: string;
 sendMode: SendMode;
}

/** A refusal the server explained is an error here, with that text. */
function accepted<T extends { explanation?: string }>(result: T): T {
 if (result.explanation) throw new Error(result.explanation);
 return result;
}

export function CampaignWizard({ lists, templates, campaign }: Props) {
 const router = useRouter();
 const { showToast } = useToast();
 const [step, setStep] = useState<Step>(1);
 const [draft, setDraft] = useState<DraftState>({
 campaignId: campaign?.id ?? null,
 setup: campaign
 ? {
 name: campaign.name,
 fromName: campaign.fromName,
 fromEmail: campaign.fromEmail,
 replyTo: campaign.replyTo ?? "",
 subject: campaign.subject,
 previewText: campaign.previewText ?? "",
 }
 : null,
 htmlBody: campaign?.htmlBody ?? "<p>Hello {{firstName}},</p>\n<p>Write your message here.</p>",
 textBody: campaign?.textBody ?? "",
 selectedListIds: campaign?.recipientLists.filter((r) => !r.list.deletedAt).map((r) => r.listId) ?? [],
 scheduledAt: "",
 sendMode: campaign ? "save" : "now",
 });
 const [submitting, setSubmitting] = useState(false);

 return (
 <div className="space-y-6 max-w-5xl">
 <div>
 <h1 className="text-2xl font-semibold text-ink-900 ">{campaign ? "Edit Campaign" : "New Campaign"}</h1>
 <p className="mt-1 text-sm text-ink-500 ">
 {campaign
 ? "Changes are saved at the last step, and apply to emails that haven't been sent yet."
 : "Create and send an email campaign in 3 steps."}
 </p>
 </div>

 <Stepper step={step} />

 {step === 1 && (
 <Step1Setup
 initial={draft.setup}
 submitting={submitting}
 onSubmit={async (values) => {
 // A saved campaign is changed once, at the end: a scheduled one could start in between.
 if (campaign) {
 setDraft((d) => ({ ...d, setup: values }));
 setStep(2);
 return;
 }
 setSubmitting(true);
 try {
 if (draft.campaignId) {
 accepted(await updateCampaign(draft.campaignId, {
 name: values.name,
 subject: values.subject,
 previewText: values.previewText || null,
 fromName: values.fromName,
 fromEmail: values.fromEmail,
 replyTo: values.replyTo || null,
 }));
 setDraft((d) => ({ ...d, setup: values }));
 } else {
 const created = accepted(await createCampaign({
 name: values.name,
 subject: values.subject,
 previewText: values.previewText || null,
 fromName: values.fromName,
 fromEmail: values.fromEmail,
 replyTo: values.replyTo || null,
 htmlBody: draft.htmlBody,
 textBody: draft.textBody || null,
 }));
 setDraft((d) => ({ ...d, campaignId: created.id, setup: values }));
 }
 setStep(2);
 } catch (err: any) {
 showToast("error", err?.message || "Failed to save");
 } finally {
 setSubmitting(false);
 }
 }}
 />
 )}

 {step === 2 && draft.campaignId && (
 <Step2Content
 campaignId={draft.campaignId}
 subject={draft.setup?.subject}
 htmlBody={draft.htmlBody}
 textBody={draft.textBody}
 templates={templates}
 submitting={submitting}
 onBack={(htmlBody, textBody) => {
 setDraft((d) => ({ ...d, htmlBody, textBody }));
 setStep(1);
 }}
 onSubmit={async (htmlBody, textBody) => {
 if (campaign) {
 setDraft((d) => ({ ...d, htmlBody, textBody }));
 setStep(3);
 return;
 }
 setSubmitting(true);
 try {
 accepted(await updateCampaign(draft.campaignId!, {
 htmlBody,
 textBody: textBody || null,
 }));
 setDraft((d) => ({ ...d, htmlBody, textBody }));
 setStep(3);
 } catch (err: any) {
 showToast("error", err?.message || "Failed to save content");
 } finally {
 setSubmitting(false);
 }
 }}
 onLoadTemplate={(t) => {
 setDraft((d) => ({
 ...d,
 htmlBody: t.htmlBody,
 textBody: t.textBody ?? "",
 }));
 showToast("success", `Loaded "${t.name}"`);
 }}
 />
 )}

 {step === 3 && draft.campaignId && (
 <Step3Recipients
 lists={lists}
 selectedListIds={draft.selectedListIds}
 scheduledAt={draft.scheduledAt}
 sendMode={draft.sendMode}
 savedStatus={campaign?.status}
 submitting={submitting}
 onBack={() => setStep(2)}
 onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
 onSubmit={async () => {
 if (!draft.selectedListIds.length) {
 showToast("error", "Select at least one list");
 return;
 }
 setSubmitting(true);
 try {
 const { setup } = draft;
 accepted(await updateCampaign(draft.campaignId!, {
 ...(campaign && setup && {
 name: setup.name,
 subject: setup.subject,
 previewText: setup.previewText || null,
 fromName: setup.fromName,
 fromEmail: setup.fromEmail,
 replyTo: setup.replyTo || null,
 htmlBody: draft.htmlBody,
 textBody: draft.textBody || null,
 }),
 listIds: draft.selectedListIds,
 }));
 if (draft.sendMode === "save") {
 showToast("success", "Campaign saved");
 } else if (draft.sendMode === "now") {
 accepted(await sendCampaign(draft.campaignId!));
 showToast("success", "Campaign sending");
 } else {
 if (!draft.scheduledAt) {
 showToast("error", "Pick a date/time");
 setSubmitting(false);
 return;
 }
 accepted(await scheduleCampaign(
 draft.campaignId!,
 new Date(draft.scheduledAt).toISOString()
 ));
 showToast("success", "Campaign scheduled");
 }
 router.push(`/email-marketing/campaigns/${draft.campaignId}`);
 } catch (err: any) {
 const msg = err?.message || "Failed to send";
 if (msg.includes("invalid_status") || msg.includes("409")) {
 showToast(
 "error",
 "Campaign is already sending/sent. Refresh to see status."
 );
 } else {
 showToast("error", msg);
 }
 } finally {
 setSubmitting(false);
 }
 }}
 />
 )}
 </div>
 );
}

function Stepper({ step }: { step: Step }) {
 const steps = ["Setup", "Content", "Recipients"];
 return (
 <ol className="flex items-center gap-2">
 {steps.map((label, i) => {
 const idx = (i + 1) as Step;
 const active = step === idx;
 const done = step > idx;
 return (
 <li key={label} className="flex items-center gap-2">
 <span
 className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-semibold ${
 done
 ? "bg-red-500 text-white"
 : active
 ? "bg-red-50 text-red-500 ring-2 ring-red-500"
 : "bg-ink-100 text-ink-500 "
 }`}
 >
 {idx}
 </span>
 <span
 className={`text-sm font-medium ${
 active
 ? "text-ink-900 "
 : "text-ink-500 "
 }`}
 >
 {label}
 </span>
 {i < steps.length - 1 && (
 <span className="w-8 h-px bg-ink-300 mx-2" />
 )}
 </li>
 );
 })}
 </ol>
 );
}

// ---------------- Step 1 ----------------

function Step1Setup({
 initial,
 submitting,
 onSubmit,
}: {
 initial: SetupValues | null;
 submitting: boolean;
 onSubmit: (values: SetupValues) => void;
}) {
 const {
 register,
 handleSubmit,
 formState: { errors },
 } = useForm<SetupValues>({
 resolver: zodResolver(setupSchema),
 defaultValues: initial ?? undefined,
 });

 return (
 <form
 onSubmit={handleSubmit(onSubmit)}
 className="bg-white border border-ink-200 rounded-xl p-6 space-y-4"
 >
 <Field label="Campaign name" error={errors.name?.message}>
 <input
 {...register("name")}
 className={inputClass}
 placeholder="Q4 Newsletter"
 />
 </Field>
 <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
 <Field label="From name" error={errors.fromName?.message}>
 <input {...register("fromName")} className={inputClass} placeholder="Acme Sales" />
 </Field>
 <Field label="From email" error={errors.fromEmail?.message}>
 <input {...register("fromEmail")} className={inputClass} placeholder="hello@acme.com" />
 </Field>
 </div>
 <Field label="Reply-to (optional)" error={errors.replyTo?.message}>
 <input {...register("replyTo")} className={inputClass} placeholder="reply@acme.com" />
 </Field>
 <Field label="Subject" error={errors.subject?.message}>
 <input
 {...register("subject")}
 className={inputClass}
 placeholder="Hello {{firstName}}, an update from Acme"
 />
 </Field>
 <Field label="Preview text (optional)" error={errors.previewText?.message}>
 <input
 {...register("previewText")}
 className={inputClass}
 placeholder="A short preview shown in the inbox..."
 />
 </Field>
 <div className="flex justify-end pt-2">
 <Button
 type="submit"
 disabled={submitting}
 >
 {submitting ? "Saving…" : "Next: Content"}
 </Button>
 </div>
 </form>
 );
}

// ---------------- Step 2 ----------------

function Step2Content({
 campaignId,
 subject,
 htmlBody: initialHtml,
 textBody: initialText,
 templates,
 submitting,
 onBack,
 onSubmit,
 onLoadTemplate,
}: {
 campaignId: string;
 subject?: string;
 htmlBody: string;
 textBody: string;
 templates: TemplateInList[];
 submitting: boolean;
 onBack: (htmlBody: string, textBody: string) => void;
 onSubmit: (htmlBody: string, textBody: string) => void;
 onLoadTemplate: (t: Template) => void;
}) {
 const [html, setHtml] = useState(initialHtml);
 const [text, setText] = useState(initialText);
 const [testRecipient, setTestRecipient] = useState("");
 const [testSending, setTestSending] = useState(false);
 const [loadingTemplate, setLoadingTemplate] = useState(false);
 const htmlRef = useRef<HTMLTextAreaElement | null>(null);
 const { showToast } = useToast();

 function insertTag(tag: string) {
 const el = htmlRef.current;
 if (!el) {
 setHtml((h) => h + tag);
 return;
 }
 const start = el.selectionStart ?? html.length;
 const end = el.selectionEnd ?? html.length;
 const next = html.slice(0, start) + tag + html.slice(end);
 setHtml(next);
 requestAnimationFrame(() => {
 el.focus();
 el.selectionStart = el.selectionEnd = start + tag.length;
 });
 }

 async function loadTemplate(id: string) {
 setLoadingTemplate(true);
 try {
 const t: Template = await getTemplate(id);
 onLoadTemplate(t);
 setHtml(t.htmlBody);
 setText(t.textBody ?? "");
 } catch {
 showToast("error", "We couldn't load this template. Reload the page and try again.");
 } finally {
 setLoadingTemplate(false);
 }
 }

 async function onTestSend() {
 if (!testRecipient) {
 showToast("error", "Enter a test recipient email");
 return;
 }
 if (!html.trim()) {
 showToast("error", "Write the HTML body first");
 return;
 }
 setTestSending(true);
 try {
 // With the text on the page; nothing is saved.
 accepted(await sendTestEmail(campaignId, testRecipient, { subject, htmlBody: html }));
 showToast("success", `Test email sent to ${testRecipient}`);
 } catch (err: any) {
 showToast("error", err?.message || "Test send failed");
 } finally {
 setTestSending(false);
 }
 }

 return (
 <div className="space-y-4">
 <p className="text-sm text-ink-500">
 We add an unsubscribe link to the end of every campaign email. Test emails don&apos;t have it.
 </p>
 {/* Toolbar */}
 <div className="flex flex-wrap items-center gap-2 bg-white border border-ink-200 rounded-xl p-3">
 <select
 onChange={(e) => {
 if (e.target.value) void loadTemplate(e.target.value);
 e.target.value = "";
 }}
 disabled={loadingTemplate}
 className={`${inputClass} max-w-xs`}
 >
 <option value="">{loadingTemplate ? "Loading template…" : "Load template…"}</option>
 {templates.map((t) => (
 <option key={t.id} value={t.id}>
 {t.name}
 </option>
 ))}
 </select>
 <select
 onChange={(e) => {
 if (e.target.value) {
 insertTag(e.target.value);
 e.target.value = "";
 }
 }}
 className={`${inputClass} max-w-xs`}
 >
 <option value="">Insert merge tag…</option>
 {MERGE_TAGS.map((tag) => (
 <option key={tag} value={tag}>
 {tag}
 </option>
 ))}
 </select>
 <div className="flex-1" />
 <input
 type="email"
 value={testRecipient}
 onChange={(e) => setTestRecipient(e.target.value)}
 placeholder="Email of a team member"
 className={`${inputClass} max-w-xs`}
 />
 <Button
 type="button"
 onClick={onTestSend}
 disabled={testSending || loadingTemplate}
 variant="outline"
 >
 {testSending ? "Sending…" : "Test send"}
 </Button>
 </div>

 <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
 <div className="space-y-3">
 <div>
 <label className="block text-xs font-semibold text-ink-700 mb-1.5 uppercase tracking-wide">
 HTML body
 </label>
 <textarea
 ref={htmlRef}
 value={html}
 onChange={(e) => setHtml(e.target.value)}
 rows={18}
 className={`${inputClass} font-mono text-xs`}
 />
 </div>
 <div>
 <label className="block text-xs font-semibold text-ink-700 mb-1.5 uppercase tracking-wide">
 Plain text body (optional)
 </label>
 <textarea
 value={text}
 onChange={(e) => setText(e.target.value)}
 rows={5}
 className={`${inputClass} font-mono text-xs`}
 />
 </div>
 </div>
 <div>
 <label className="block text-xs font-semibold text-ink-700 mb-1.5 uppercase tracking-wide">
 Preview
 </label>
 <iframe
 title="Email preview"
 sandbox="allow-same-origin"
 srcDoc={html}
 className="w-full h-[640px] bg-white border border-ink-200 rounded-lg"
 />
 </div>
 </div>

 <div className="flex justify-between pt-2">
 <Button
 onClick={() => onBack(html, text)}
 variant="outline"
 >
 Back
 </Button>
 <Button
 onClick={() => onSubmit(html, text)}
 disabled={submitting || loadingTemplate}
 >
 {submitting ? "Saving…" : "Next: Recipients"}
 </Button>
 </div>
 </div>
 );
}

// ---------------- Step 3 ----------------

function Step3Recipients({
 lists,
 selectedListIds,
 scheduledAt,
 sendMode,
 savedStatus,
 submitting,
 onBack,
 onChange,
 onSubmit,
}: {
 lists: List[];
 selectedListIds: string[];
 scheduledAt: string;
 sendMode: SendMode;
 savedStatus?: string;
 submitting: boolean;
 onBack: () => void;
 onChange: (patch: Partial<DraftState>) => void;
 onSubmit: () => void;
}) {
 const estimatedReach = lists
 .filter((l) => selectedListIds.includes(l.id))
 .reduce((acc, l) => acc + (l.memberCount ?? 0), 0);

 function toggleList(id: string) {
 if (selectedListIds.includes(id)) {
 onChange({ selectedListIds: selectedListIds.filter((x) => x !== id) });
 } else {
 onChange({ selectedListIds: [...selectedListIds, id] });
 }
 }

 return (
 <div className="bg-white border border-ink-200 rounded-xl p-6 space-y-5">
 <div>
 <h3 className="text-sm font-semibold text-ink-900 mb-2">Recipient lists</h3>
 {lists.length === 0 ? (
 <p className="text-sm text-ink-500 ">
 No lists yet. Create one first.
 </p>
 ) : (
 <div className="space-y-2 max-h-72 overflow-y-auto">
 {lists.map((l) => (
 <label
 key={l.id}
 className="flex items-center gap-3 p-3 rounded-lg border border-ink-200 cursor-pointer hover:bg-ink-50 "
 >
 <input
 type="checkbox"
 checked={selectedListIds.includes(l.id)}
 onChange={() => toggleList(l.id)}
 className="rounded border-ink-200"
 />
 <div className="flex-1 min-w-0">
 <p className="text-sm font-medium text-ink-900 ">{l.name}</p>
 {l.description && (
 <p className="text-xs text-ink-500 truncate">
 {l.description}
 </p>
 )}
 </div>
 <span className="text-xs text-ink-500 ">
 {(l.memberCount ?? 0).toLocaleString()} members
 </span>
 </label>
 ))}
 </div>
 )}
 {selectedListIds.length > 0 && (
 <p className="mt-2 text-xs text-ink-500 ">
 Estimated reach: {estimatedReach.toLocaleString()} (may be lower after dedupe)
 </p>
 )}
 </div>

 <div>
 <h3 className="text-sm font-semibold text-ink-900 mb-2">Send</h3>
 {savedStatus === "PAUSED" ? (
 <p className="text-sm text-ink-700">The campaign stays paused. Press Resume on its page to go on sending.</p>
 ) : (
 <div className="flex items-center gap-4">
 {savedStatus && (
 <label className="flex items-center gap-2">
 <input
 type="radio"
 name="sendMode"
 checked={sendMode === "save"}
 onChange={() => onChange({ sendMode: "save" })}
 />
 <span className="text-sm text-ink-700 ">
 {savedStatus === "SCHEDULED" ? "Save and keep the date" : "Save without sending"}
 </span>
 </label>
 )}
 <label className="flex items-center gap-2">
 <input
 type="radio"
 name="sendMode"
 checked={sendMode === "now"}
 onChange={() => onChange({ sendMode: "now" })}
 />
 <span className="text-sm text-ink-700 ">Send now</span>
 </label>
 <label className="flex items-center gap-2">
 <input
 type="radio"
 name="sendMode"
 checked={sendMode === "schedule"}
 onChange={() => onChange({ sendMode: "schedule" })}
 />
 <span className="text-sm text-ink-700 ">Schedule</span>
 </label>
 </div>
 )}
 {sendMode === "schedule" && (
 <input
 type="datetime-local"
 value={scheduledAt}
 onChange={(e) => onChange({ scheduledAt: e.target.value })}
 className={`${inputClass} mt-3 max-w-xs`}
 />
 )}
 </div>

 <div className="flex justify-between pt-2">
 <Button
 onClick={onBack}
 variant="outline"
 >
 Back
 </Button>
 <Button
 onClick={onSubmit}
 disabled={submitting || selectedListIds.length === 0}
 >
 {submitting
 ? "Working…"
 : sendMode === "save"
 ? "Save campaign"
 : sendMode === "now"
 ? "Send campaign"
 : "Schedule campaign"}
 </Button>
 </div>
 </div>
 );
}

// ---------------- Shared ----------------

const inputClass =
 "block w-full rounded-lg border border-ink-200 bg-white px-3 py-2 text-sm text-ink-900 placeholder:text-ink-400 focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500";

function Field({
 label,
 children,
 error,
}: {
 label: string;
 children: React.ReactNode;
 error?: string;
}) {
 return (
 <div>
 <label className="block text-xs font-semibold text-ink-700 mb-1.5 uppercase tracking-wide">
 {label}
 </label>
 {children}
 {error && <p className="mt-1 text-xs text-red-600 ">{error}</p>}
 </div>
 );
}

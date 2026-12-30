"use client";

import { unstable_rethrow } from "next/navigation";
import { useState, useTransition } from "react";
import toast from "react-hot-toast";
import {
 AiCallerSettings,
 updateAiCallerSettings,
} from "@/app/actions/ai-caller";
import { Button } from "@/components/ui/button";

interface AiCallerFormProps {
 canEdit: boolean;
 initial: AiCallerSettings;
}

/** The server refuses a script that still has these brackets. */
const STARTER =
 "Our company offers [what you offer]. The goal of this call is [what you want from the call]. Be friendly and brief. If they are busy, ask when is a better time to call.";

export function AiCallerForm({ initial, canEdit }: AiCallerFormProps) {
 const [aiCallerName, setAiCallerName] = useState(initial.aiCallerName ?? "");
 const [aiCallerCompany, setAiCallerCompany] = useState(
 initial.aiCallerCompany ?? ""
 );
 const [aiCallerPhone, setAiCallerPhone] = useState(initial.aiCallerPhone ?? "");
 const [aiSystemPrompt, setAiSystemPrompt] = useState(
 initial.aiSystemPrompt ?? ""
 );
 const [pending, startTransition] = useTransition();

 function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
 e.preventDefault();
 startTransition(async () => {
 try {
 const result = await updateAiCallerSettings({
 aiCallerName: aiCallerName.trim(),
 aiCallerCompany: aiCallerCompany.trim(),
 aiCallerPhone: aiCallerPhone.trim(),
 aiSystemPrompt: aiSystemPrompt.trim(),
 });
 if (result.explanation) toast.error(result.explanation);
 else toast.success("AI caller settings saved.");
 } catch (err: unknown) {
 unstable_rethrow(err);
 toast.error(
 "Failed to save: " +
 (err instanceof Error ? err.message : "Unknown error")
 );
 }
 });
 }

 return (
 <form onSubmit={handleSubmit} className="space-y-5">
 {!canEdit && <p className="text-sm text-ink-700">Only an admin can change these settings.</p>}
 <fieldset disabled={!canEdit} className="space-y-5">
 <Field
 label="Caller Name"
 description="The name your AI gives itself at the start of every call"
 >
 <input
 type="text"
 value={aiCallerName}
 onChange={(e) => setAiCallerName(e.target.value)}
 placeholder="Alex"
 maxLength={50}
 className={inputClass}
 />
 </Field>

 <Field
 label="Company Name"
 description={`Every call opens with: "Hi, this is ${aiCallerName.trim() || "Alex"} from ${aiCallerCompany.trim() || "your company"}. Is this …?"`}
 >
 <input
 type="text"
 value={aiCallerCompany}
 onChange={(e) => setAiCallerCompany(e.target.value)}
 placeholder="Acme Corp"
 maxLength={100}
 className={inputClass}
 />
 </Field>

 <Field
 label="Contact Phone"
 description="Phone number shared if prospect asks (optional)"
 >
 <input
 type="text"
 value={aiCallerPhone}
 onChange={(e) => setAiCallerPhone(e.target.value)}
 placeholder="+1 416 555 0100"
 className={inputClass}
 />
 </Field>

 <Field
 label="Script"
 description="What your company offers, what the call is for and what the AI should ask. Without a script, nobody can be called."
 >
 <textarea
 rows={6}
 value={aiSystemPrompt}
 onChange={(e) => setAiSystemPrompt(e.target.value)}
 placeholder="We clean offices in Toronto. The goal of this call is to book a free visit..."
 required
 maxLength={5000}
 className={`${inputClass} resize-y font-mono`}
 />
 <p className="text-[11px] text-ink-400 mt-1">
 {aiSystemPrompt.length}/5000 characters
 </p>
 {!aiSystemPrompt.trim() && (
 <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => setAiSystemPrompt(STARTER)}>
 Start with an example
 </Button>
 )}
 {/\[what you/i.test(aiSystemPrompt) && (
 <p className="mt-1 text-xs text-ink-700">Replace the parts in [brackets] before you save.</p>
 )}
 </Field>

 </fieldset>

 <div className="pt-1">
 <Button type="submit" disabled={pending || !canEdit}>
 {pending ? (
 <>
 <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
 <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
 <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
 </svg>
 Saving...
 </>
 ) : (
 "Save AI Caller"
 )}
 </Button>
 </div>
 </form>
 );
}

const inputClass =
 "block w-full rounded-lg border border-ink-200 bg-white px-3 py-2.5 text-sm text-ink-900 placeholder:text-ink-400 focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500";

function Field({
 label,
 description,
 children,
}: {
 label: string;
 description?: string;
 children: React.ReactNode;
}) {
 return (
 <div className="space-y-1.5">
 <label className="block text-sm font-medium text-ink-700 ">
 {label}
 </label>
 {description && (
 <p className="text-xs text-ink-400 ">{description}</p>
 )}
 {children}
 </div>
 );
}

"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast";
import { createAutomation } from "@/app/actions/email-marketing";
import { Button } from "@/components/ui/button";
import { BRANCH_FIELDS, TRIGGER_LABELS, UNAVAILABLE_NOTICE, type Trigger } from "../triggers";

type Condition = { field: string; op: "="; value: string };

/** What the server takes. A branch points at later steps by their position. */
type Step =
 | { kind: "WAIT"; days: number }
 | { kind: "SEND_EMAIL"; templateId: string; subjectOverride?: string }
 | { kind: "BRANCH"; condition: Condition; ifTrue: number; ifFalse: number };

/**
 * A step being edited. A branch points at steps by id, so it keeps pointing at
 * the same step when others are added or removed. `null`: not chosen yet, or
 * the chosen step was removed.
 */
type DraftStep = { id: number } & (
 | Exclude<Step, { kind: "BRANCH" }>
 | { kind: "BRANCH"; condition: Condition; ifTrue: number | null; ifFalse: number | null }
);

const KIND_LABELS: Record<Step["kind"], string> = {
 WAIT: "Wait",
 SEND_EMAIL: "Send email",
 BRANCH: "Branch",
};

const MAX_STEPS = 50;
const MAX_WAIT_DAYS = 365;

interface Template {
 id: string;
 name: string;
}

const inputClass =
 "block w-full rounded-lg border border-ink-200 bg-white px-3 py-2 text-sm";

function defaultStep(id: number, kind: Step["kind"]): DraftStep {
 if (kind === "WAIT") return { id, kind: "WAIT", days: 1 };
 if (kind === "SEND_EMAIL") return { id, kind: "SEND_EMAIL", templateId: "" };
 return {
 id,
 kind: "BRANCH",
 condition: { field: "", op: "=", value: "" },
 ifTrue: null,
 ifFalse: null,
 };
}

function validateLocally(steps: DraftStep[]): string | null {
 if (steps.length === 0) return "Add at least one step";
 if (steps.length > MAX_STEPS) return `Use ${MAX_STEPS} steps or fewer`;
 for (let i = 0; i < steps.length; i++) {
 const s = steps[i];
 if (s.kind === "SEND_EMAIL" && !s.templateId) return `Step ${i + 1}: pick a template`;
 if (s.kind === "WAIT" && (!Number.isFinite(s.days) || s.days < 0 || s.days > MAX_WAIT_DAYS))
 return `Step ${i + 1}: days must be between 0 and ${MAX_WAIT_DAYS}`;
 if (s.kind === "BRANCH") {
 if (!s.condition.field) return `Step ${i + 1}: choose what to compare`;
 if (!s.condition.value.trim()) return `Step ${i + 1}: enter a value to compare with`;
 if (i === steps.length - 1)
 return `Step ${i + 1}: a branch can't be the last step. Add a step after it, or remove it.`;
 const later = steps.slice(i + 1).map((x) => x.id);
 if (s.ifTrue === null || !later.includes(s.ifTrue) || s.ifFalse === null || !later.includes(s.ifFalse))
 return `Step ${i + 1}: choose a later step for both "If true" and "If false"`;
 }
 }
 return null;
}

/** Only for steps that passed `validateLocally`. */
function toSequence(steps: DraftStep[]): Step[] {
 const position = (id: number | null) => steps.findIndex((s) => s.id === id);
 return steps.map((s): Step => {
 if (s.kind === "WAIT") return { kind: s.kind, days: s.days };
 if (s.kind === "SEND_EMAIL")
 return { kind: s.kind, templateId: s.templateId, subjectOverride: s.subjectOverride };
 return { kind: s.kind, condition: s.condition, ifTrue: position(s.ifTrue), ifFalse: position(s.ifFalse) };
 });
}

export function AutomationBuilder({
 templates,
 available,
}: {
 templates: Template[];
 available: boolean;
}) {
 const router = useRouter();
 const { showToast } = useToast();
 const [name, setName] = useState("");
 const [trigger, setTrigger] = useState<Trigger>("LEAD_QUALIFIED");
 const [steps, setSteps] = useState<DraftStep[]>([{ id: 0, kind: "WAIT", days: 1 }]);
 const [active, setActive] = useState(false);
 const [saving, setSaving] = useState(false);
 const nextId = useRef(1);

 function addStep(at: number, kind: Step["kind"]) {
 const step = defaultStep(nextId.current++, kind);
 setSteps((prev) => [...prev.slice(0, at), step, ...prev.slice(at)]);
 }

 function removeStep(id: number) {
 setSteps((prev) =>
 prev
 .filter((s) => s.id !== id)
 .map((s) =>
 s.kind === "BRANCH"
 ? {
 ...s,
 ifTrue: s.ifTrue === id ? null : s.ifTrue,
 ifFalse: s.ifFalse === id ? null : s.ifFalse,
 }
 : s
 )
 );
 }

 function updateStep(next: DraftStep) {
 setSteps((prev) => prev.map((s) => (s.id === next.id ? next : s)));
 }

 async function onSave() {
 if (!name.trim()) {
 showToast("error", "Enter a name");
 return;
 }
 const issue = validateLocally(steps);
 if (issue) {
 showToast("error", issue);
 return;
 }
 setSaving(true);
 try {
 const result = await createAutomation({
 name: name.trim(),
 trigger,
 active: available && active,
 sequence: toSequence(steps),
 });
 if (result.explanation) {
 showToast("error", result.explanation);
 return;
 }
 showToast("success", "Automation created");
 router.push("/email-marketing/automations");
 } catch {
 showToast("error", "We couldn't save the automation. Check your steps and try again.");
 } finally {
 setSaving(false);
 }
 }

 return (
 <div className="space-y-6 max-w-3xl">
 <div>
 <h1 className="text-2xl font-semibold text-ink-900 ">New Automation</h1>
 <p className="mt-1 text-sm text-ink-500 ">
 Build a trigger-based sequence.
 </p>
 </div>

 {!available && (
 <p className="rounded-xl border border-ink-200 bg-white px-4 py-3 text-sm text-ink-700">
 {UNAVAILABLE_NOTICE}
 </p>
 )}

 <div className="bg-white border border-ink-200 rounded-xl p-5 space-y-4">
 <div>
 <label className="block text-xs font-semibold text-ink-700 mb-1.5 uppercase tracking-wide">
 Name
 </label>
 <input value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
 </div>
 <div>
 <label className="block text-xs font-semibold text-ink-700 mb-1.5 uppercase tracking-wide">
 Trigger
 </label>
 <select
 value={trigger}
 onChange={(e) => setTrigger(e.target.value as Trigger)}
 className={inputClass}
 >
 {Object.entries(TRIGGER_LABELS).map(([value, label]) => (
 <option key={value} value={value}>
 {label}
 </option>
 ))}
 </select>
 </div>
 {available && (
 <label className="flex items-center gap-2">
 <input
 type="checkbox"
 checked={active}
 onChange={(e) => setActive(e.target.checked)}
 />
 <span className="text-sm text-ink-700 ">Activate immediately</span>
 </label>
 )}
 </div>

 <div className="space-y-3">
 <div className="flex items-center justify-between">
 <h2 className="text-sm font-semibold text-ink-900 ">Sequence</h2>
 </div>
 {steps.map((s, idx) => (
 <div key={s.id} className="space-y-2">
 <StepCard
 index={idx}
 step={s}
 templates={templates}
 steps={steps}
 onChange={updateStep}
 onRemove={() => removeStep(s.id)}
 />
 <AddStepBetween onAdd={(k) => addStep(idx + 1, k)} />
 </div>
 ))}
 {steps.length === 0 && <AddStepBetween onAdd={(k) => addStep(0, k)} />}
 </div>

 <div className="flex justify-end pt-2">
 <Button
 onClick={onSave}
 disabled={saving}
 >
 {saving ? "Saving…" : "Save automation"}
 </Button>
 </div>
 </div>
 );
}

function AddStepBetween({ onAdd }: { onAdd: (kind: Step["kind"]) => void }) {
 return (
 <div className="flex items-center gap-2 justify-center">
 <Button onClick={() => onAdd("WAIT")} variant="outline" size="sm">
 + Wait
 </Button>
 <Button onClick={() => onAdd("SEND_EMAIL")} variant="outline" size="sm">
 + Send Email
 </Button>
 <Button onClick={() => onAdd("BRANCH")} variant="outline" size="sm">
 + Branch
 </Button>
 </div>
 );
}

function StepCard({
 index,
 step,
 templates,
 steps,
 onChange,
 onRemove,
}: {
 index: number;
 step: DraftStep;
 templates: Template[];
 steps: DraftStep[];
 onChange: (next: DraftStep) => void;
 onRemove: () => void;
}) {
 return (
 <div className="bg-white border border-ink-200 rounded-xl p-4">
 <div className="flex items-center justify-between mb-3">
 <h3 className="text-sm font-semibold text-ink-900 ">
 Step {index + 1} ·{" "}
 <span className="font-normal text-ink-500 ">{KIND_LABELS[step.kind]}</span>
 </h3>
 <Button
 onClick={onRemove}
 variant="link"
 size="sm"
 className="h-auto p-0 text-red-600"
 >
 Remove
 </Button>
 </div>
 {step.kind === "WAIT" && (
 <div>
 <label className="block text-xs font-medium text-ink-700 mb-1">
 Days
 </label>
 <input
 type="number"
 min={0}
 value={step.days}
 max={MAX_WAIT_DAYS}
 onChange={(e) => onChange({ ...step, days: Number(e.target.value) })}
 className={`${inputClass} max-w-[160px]`}
 />
 </div>
 )}
 {step.kind === "SEND_EMAIL" && (
 <div className="space-y-3">
 <div>
 <label className="block text-xs font-medium text-ink-700 mb-1">
 Template
 </label>
 <select
 value={step.templateId}
 onChange={(e) => onChange({ ...step, templateId: e.target.value })}
 className={inputClass}
 >
 <option value="">— Select —</option>
 {templates.map((t) => (
 <option key={t.id} value={t.id}>
 {t.name}
 </option>
 ))}
 </select>
 </div>
 <div>
 <label className="block text-xs font-medium text-ink-700 mb-1">
 Subject override (optional)
 </label>
 <input
 value={step.subjectOverride ?? ""}
 onChange={(e) =>
 onChange({ ...step, subjectOverride: e.target.value || undefined })
 }
 className={inputClass}
 />
 </div>
 </div>
 )}
 {step.kind === "BRANCH" && (
 <div className="space-y-3">
 <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
 <div>
 <label className="block text-xs font-medium text-ink-700 mb-1">
 Field
 </label>
 <select
 aria-label="Field"
 value={step.condition.field}
 onChange={(e) =>
 onChange({
 ...step,
 condition: { ...step.condition, field: e.target.value },
 })
 }
 className={inputClass}
 >
 <option value="">Choose a field</option>
 {Object.entries(BRANCH_FIELDS).map(([value, label]) => (
 <option key={value} value={value}>
 {label}
 </option>
 ))}
 </select>
 </div>
 <div>
 <label className="block text-xs font-medium text-ink-700 mb-1">
 Comparison
 </label>
 <input value={step.condition.field === "tag" ? "contact has it" : "equals"} disabled className={inputClass} />
 </div>
 <div>
 <label className="block text-xs font-medium text-ink-700 mb-1">
 Value
 </label>
 <input
 aria-label="Value"
 maxLength={500}
 value={step.condition.value}
 onChange={(e) =>
 onChange({
 ...step,
 condition: { ...step.condition, value: e.target.value },
 })
 }
 className={inputClass}
 />
 </div>
 </div>
 {index === steps.length - 1 ? (
 <p className="text-sm text-red-600">
 A branch can only go to a later step, and there is none. Add a step
 after this one or remove the branch. You can&apos;t save it like this.
 </p>
 ) : (
 <div className="grid grid-cols-2 gap-3">
 <TargetSelect
 label="If true, go to"
 value={step.ifTrue}
 index={index}
 steps={steps}
 onChange={(ifTrue) => onChange({ ...step, ifTrue })}
 />
 <TargetSelect
 label="If false, go to"
 value={step.ifFalse}
 index={index}
 steps={steps}
 onChange={(ifFalse) => onChange({ ...step, ifFalse })}
 />
 </div>
 )}
 </div>
 )}
 </div>
 );
}

/** Offers only the steps after the branch. */
function TargetSelect({
 label,
 value,
 index,
 steps,
 onChange,
}: {
 label: string;
 value: number | null;
 index: number;
 steps: DraftStep[];
 onChange: (id: number | null) => void;
}) {
 return (
 <div>
 <label className="block text-xs font-medium text-ink-700 mb-1">{label}</label>
 <select
 aria-label={label}
 value={value ?? ""}
 onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
 className={inputClass}
 >
 <option value="">Choose a step</option>
 {steps.slice(index + 1).map((s, i) => (
 <option key={s.id} value={s.id}>
 Step {index + i + 2}: {KIND_LABELS[s.kind]}
 </option>
 ))}
 </select>
 </div>
 );
}

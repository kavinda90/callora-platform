/**
 * Automation sequence validator. Mirrored from
 * backend/src/routes/emailMarketing/automationSchema.ts.
 */

import { MAX_SUBJECT } from "../../lib/mergeTags.js";

/** The whole sequence as JSON: it is read for every run, and the page lists them all. */
const MAX_SEQUENCE = 100_000;

export type AutomationStep =
  | { kind: "WAIT"; days: number }
  | { kind: "SEND_EMAIL"; templateId: string; subjectOverride?: string }
  | {
      kind: "BRANCH";
      condition: { field: string; op: "="; value: string };
      ifTrue: number;
      ifFalse: number;
    };

/** Null, or what is wrong, in words the page shows to the customer. */
export function validateAutomationSequence(seq: unknown): string | null {
  if (!Array.isArray(seq) || seq.length === 0) return "Add at least one step.";
  if (seq.length > 50) return "An automation can have at most 50 steps.";
  if (JSON.stringify(seq).length > MAX_SEQUENCE) return "The steps are too long together. Shorten the subjects or remove some steps.";

  for (let i = 0; i < seq.length; i++) {
    const s = seq[i] as any;
    // As the page counts them.
    const step = `Step ${i + 1}`;
    if (!s || typeof s !== "object") return `${step}: this step is not valid.`;
    if (s.kind === "WAIT") {
      if (typeof s.days !== "number" || !Number.isFinite(s.days) || s.days < 0 || s.days > 365) {
        return `${step}: days must be between 0 and 365.`;
      }
    } else if (s.kind === "SEND_EMAIL") {
      if (typeof s.templateId !== "string" || !s.templateId.length) {
        return `${step}: pick a template.`;
      }
      if (s.subjectOverride !== undefined && typeof s.subjectOverride !== "string") {
        return `${step}: the subject must be text.`;
      }
      if (s.subjectOverride && s.subjectOverride.length > MAX_SUBJECT) {
        return `${step}: the subject is too long. Use ${MAX_SUBJECT} characters or fewer.`;
      }
    } else if (s.kind === "BRANCH") {
      if (!s.condition || typeof s.condition !== "object") return `${step}: the condition is missing.`;
      if (typeof s.condition.field !== "string") return `${step}: the condition needs a field.`;
      if (s.condition.op !== "=") return `${step}: a condition can only use "=".`;
      if (typeof s.condition.value !== "string") return `${step}: the condition needs a value.`;
      for (const k of ["ifTrue", "ifFalse"] as const) {
        const v = s[k];
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v >= seq.length) {
          return `${step}: choose a later step for both "If true" and "If false".`;
        }
        // Forwards only, so that each step happens once per run (CAL-169).
        if (v <= i) return `${step}: choose a later step for both "If true" and "If false".`;
      }
    } else {
      return `${step}: this kind of step is not known.`;
    }
  }

  return null;
}

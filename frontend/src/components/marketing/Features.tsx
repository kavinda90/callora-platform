import {
  Brain,
  Mail,
  Workflow,
  KanbanSquare,
  BarChart3,
  Plug,
} from "lucide-react";
import { Section, SectionHead } from "./primitives";
import { Reveal } from "./Reveal";

const FEATURES = [
  {
    icon: Brain,
    title: "Calling intelligence",
    body: "Per-lead enrichment, predicted best-time-to-call, prompt A/B testing, and transcript-grounded objection handling — built in.",
  },
  {
    icon: Mail,
    title: "Cold email & multi-channel",
    body: "AI-personalized openers, spam linter, reply classification, and orchestrated EMAIL → CALL → WAIT sequences.",
  },
  {
    icon: Workflow,
    title: "Mid-call AI tools",
    body: "Books meetings, quotes pricing, sends follow-ups, escalates to a human — all during the live call.",
  },
  {
    icon: KanbanSquare,
    title: "Built-in CRM",
    body: "Contacts, deals, tasks, notes, and pipeline kanban. Calls auto-attach to records — no copy-paste.",
  },
  {
    icon: BarChart3,
    title: "Analytics Pro",
    body: "Per-call scorecards, cohort funnels, cost rollups by campaign × variant × area code.",
  },
  {
    icon: Plug,
    title: "Native integrations",
    body: "Bidirectional CRM sync, calendar (Google &amp; Outlook), and metered billing — all built in.",
  },
];

export function Features() {
  return (
    <Section id="features" surface="white">
      <Reveal>
        <SectionHead
          eyebrow="02 — Features"
          title={
            <>
              One platform.
              <br />
              The whole outbound stack.
            </>
          }
          lead="Calling, cold email, CRM, analytics, integrations — all in one place, with a consistent data model under the hood."
        />
      </Reveal>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
        {FEATURES.map((f, i) => (
          <Reveal key={f.title} delay={(i % 3) * 0.08}>
            <article className="h-full rounded-2xl border border-ink-200 bg-paper p-7 transition-shadow duration-300 hover:shadow-card">
              <f.icon size={28} strokeWidth={1.75} className="text-ink-900" />
              <h3
                className="mt-7 font-sans font-semibold text-ink-900"
                style={{ fontSize: "20px", letterSpacing: "-0.014em" }}
              >
                {f.title}
              </h3>
              <p
                className="mt-2 text-ink-600"
                style={{ fontSize: "14px", lineHeight: 1.6 }}
              >
                {f.body}
              </p>
            </article>
          </Reveal>
        ))}
      </div>
    </Section>
  );
}

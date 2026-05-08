"use client";

import { motion } from "framer-motion";
import {
  Brain,
  Mail,
  Workflow,
  KanbanSquare,
  BarChart3,
  Plug,
} from "lucide-react";

const FEATURES = [
  {
    icon: Brain,
    title: "Calling intelligence",
    body: "Per-lead enrichment, predicted best-time-to-call, prompt A/B testing, and pgvector RAG for objection handling — built in.",
    span: "lg:col-span-2",
    visual: <CallScoreVisual />,
  },
  {
    icon: Mail,
    title: "Cold email & multi-channel",
    body: "AI-personalized openers, spam linter, reply classification, and orchestrated EMAIL → CALL → WAIT sequences.",
    span: "lg:col-span-1",
    visual: <EmailVisual />,
  },
  {
    icon: Workflow,
    title: "Mid-call AI tools",
    body: "Books meetings, quotes pricing, sends follow-ups, escalates to a human — all during the live call.",
    span: "lg:col-span-1",
    visual: <ToolsVisual />,
  },
  {
    icon: KanbanSquare,
    title: "Built-in CRM",
    body: "Contacts, deals, tasks, notes, and pipeline kanban. Calls auto-attach to records — no copy-paste.",
    span: "lg:col-span-1",
    visual: null,
  },
  {
    icon: BarChart3,
    title: "Analytics Pro",
    body: "Per-call scorecards, cohort funnels, cost rollups by campaign × variant × area code.",
    span: "lg:col-span-1",
    visual: null,
  },
  {
    icon: Plug,
    title: "Native integrations",
    body: "GoHighLevel sync, Google Calendar, Outlook, Stripe metered billing — all bidirectional.",
    span: "lg:col-span-1",
    visual: null,
  },
];

export function Features() {
  return (
    <section id="features" className="relative py-24 md:py-32 bg-cloud">
      <div className="max-w-7xl mx-auto px-6">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.5 }}
          className="text-center max-w-3xl mx-auto mb-16"
        >
          <span className="inline-block text-xs font-semibold tracking-[0.2em] uppercase text-callora-500 mb-4">
            Features
          </span>
          <h2 className="font-display text-4xl md:text-5xl font-extrabold tracking-tight text-ink text-balance">
            One platform.
            <br />
            <span className="text-callora-500">The whole outbound stack.</span>
          </h2>
        </motion.div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {FEATURES.map((feature, i) => (
            <motion.div
              key={feature.title}
              initial={{ opacity: 0, y: 24 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.5, delay: (i % 3) * 0.08 }}
              whileHover={{ y: -3 }}
              className={`group relative overflow-hidden rounded-2xl bg-white border border-mist p-7 hover:border-callora-200 hover:shadow-xl transition-all ${feature.span}`}
            >
              <div className="absolute -right-12 -top-12 w-40 h-40 rounded-full bg-callora-50 opacity-0 group-hover:opacity-100 transition-opacity duration-500" />

              <div className="relative flex items-start gap-4 mb-4">
                <div className="shrink-0 w-11 h-11 rounded-xl bg-callora-50 text-callora-500 flex items-center justify-center group-hover:bg-callora-500 group-hover:text-white transition-colors">
                  <feature.icon size={20} />
                </div>
                <div>
                  <h3 className="font-display text-lg font-bold text-ink">
                    {feature.title}
                  </h3>
                </div>
              </div>
              <p className="relative text-sm text-steel leading-relaxed">
                {feature.body}
              </p>

              {feature.visual && (
                <div className="relative mt-6">{feature.visual}</div>
              )}
            </motion.div>
          ))}
        </div>
      </div>
    </section>
  );
}

function CallScoreVisual() {
  return (
    <div className="rounded-xl border border-mist bg-snow p-4">
      <div className="flex items-center justify-between mb-3">
        <div className="text-xs font-semibold text-steel">
          Northwood Tax &amp; Advisory
        </div>
        <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-success/10 text-success">
          · Qualified
        </span>
      </div>
      <div className="flex items-end gap-3">
        <div className="text-4xl font-extrabold text-ink tabular-nums">
          87
          <span className="text-base text-fog font-medium">/100</span>
        </div>
        <div className="flex-1 pb-2">
          <div className="h-2 bg-cloud rounded-full overflow-hidden">
            <motion.div
              initial={{ width: 0 }}
              whileInView={{ width: "87%" }}
              viewport={{ once: true }}
              transition={{ duration: 1.2, ease: "easeOut" }}
              className="h-full bg-gradient-to-r from-callora-400 to-callora-600 rounded-full"
            />
          </div>
        </div>
      </div>
      <div className="mt-3 text-xs text-steel italic">
        &ldquo;Mentioned budget on call, asked about pricing tier.&rdquo;
      </div>
    </div>
  );
}

function EmailVisual() {
  return (
    <div className="space-y-2">
      {["Step 1 · AI opener", "Step 2 · Follow-up", "Step 3 · Call leg"].map(
        (label, i) => (
          <motion.div
            key={label}
            initial={{ opacity: 0, x: -10 }}
            whileInView={{ opacity: 1, x: 0 }}
            viewport={{ once: true }}
            transition={{ delay: 0.2 + i * 0.1 }}
            className="flex items-center gap-2 px-3 py-2 rounded-lg bg-snow border border-mist text-xs text-steel"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-callora-500" />
            {label}
          </motion.div>
        )
      )}
    </div>
  );
}

function ToolsVisual() {
  const tools = ["book_meeting", "lookup_pricing", "escalate_to_human"];
  return (
    <div className="flex flex-wrap gap-1.5">
      {tools.map((t) => (
        <code
          key={t}
          className="font-mono text-[10px] px-2 py-1 rounded bg-ink text-callora-400 border border-slate"
        >
          {t}
        </code>
      ))}
    </div>
  );
}

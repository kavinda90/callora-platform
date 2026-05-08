"use client";

import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Plus } from "lucide-react";

const ITEMS = [
  {
    q: "How quickly can I be on a real call?",
    a: "Same day. New tenants land in sandbox mode with synthetic calls so you can validate the flow without spending a dollar — the onboarding checklist walks you through Discover → Score → Call → Book in under 10 minutes. Flip the sandbox toggle to go live.",
  },
  {
    q: "Does it sound robotic?",
    a: "Vapi's voice models pass for human in 80%+ of calls. The AI also handles objections in real time using transcript-grounded RAG over your past wins, so it doesn't repeat the same line every call.",
  },
  {
    q: "What about compliance?",
    a: "DNC scrubbing runs before every dial — platform-wide and per-org. Consent logging, hard-stop keyword detection, and area-code-matched local presence are built in. CASL, PDPA, and TCPA frameworks supported.",
  },
  {
    q: "Can I bring my own data?",
    a: "Yes — CSV upload for leads, GoHighLevel bidirectional sync, Google Calendar / Outlook calendar sync. The CRM is built in but plays nicely with what you already use.",
  },
  {
    q: "How is this priced?",
    a: "Flat monthly subscription per plan, plus PAYG metered billing for call minutes and qualified leads. Per-org daily and monthly spend caps prevent surprises. See the pricing section above.",
  },
  {
    q: "What if a number gets flagged as spam?",
    a: "The reputation defense scans your dedicated numbers daily against Hiya, FreeCallerRegistry, and answer-rate decay. Anything trending bad gets auto-quarantined before it poisons your pickup rate.",
  },
];

export function FAQ() {
  const [open, setOpen] = useState<number | null>(0);

  return (
    <section id="faq" className="relative py-24 md:py-32 bg-snow">
      <div className="max-w-3xl mx-auto px-6">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.5 }}
          className="text-center mb-14"
        >
          <span className="inline-block text-xs font-semibold tracking-[0.2em] uppercase text-callora-500 mb-4">
            FAQ
          </span>
          <h2 className="font-display text-4xl md:text-5xl font-extrabold tracking-tight text-ink text-balance">
            Questions, answered.
          </h2>
        </motion.div>

        <div className="space-y-3">
          {ITEMS.map((item, i) => {
            const isOpen = open === i;
            return (
              <motion.div
                key={item.q}
                initial={{ opacity: 0, y: 12 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ duration: 0.3, delay: i * 0.04 }}
                className="rounded-xl border border-mist bg-white overflow-hidden"
              >
                <button
                  onClick={() => setOpen(isOpen ? null : i)}
                  className="w-full flex items-center justify-between gap-6 px-6 py-5 text-left hover:bg-cloud transition-colors"
                >
                  <span className="font-semibold text-ink">{item.q}</span>
                  <motion.div
                    animate={{ rotate: isOpen ? 45 : 0 }}
                    transition={{ duration: 0.25 }}
                    className={`shrink-0 w-7 h-7 rounded-full flex items-center justify-center ${
                      isOpen
                        ? "bg-callora-500 text-white"
                        : "bg-cloud text-steel"
                    }`}
                  >
                    <Plus size={16} strokeWidth={2.5} />
                  </motion.div>
                </button>
                <AnimatePresence initial={false}>
                  {isOpen && (
                    <motion.div
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: "auto", opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      transition={{ duration: 0.3 }}
                      className="overflow-hidden"
                    >
                      <div className="px-6 pb-5 text-sm text-steel leading-relaxed">
                        {item.a}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </motion.div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

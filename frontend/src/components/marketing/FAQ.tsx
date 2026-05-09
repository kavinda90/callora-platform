"use client";

import { useState } from "react";
import { Plus, Minus } from "lucide-react";
import { Eyebrow, SectionTitle } from "./primitives";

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
    <section id="faq" className="section-pad border-t border-ink-200 bg-paper">
      <div className="mx-auto max-w-page">
        <div className="mb-14">
          <Eyebrow>07 — FAQ</Eyebrow>
          <SectionTitle>Questions, answered.</SectionTitle>
        </div>

        <div className="mx-auto max-w-[760px] divide-y divide-ink-200 border-y border-ink-200">
          {ITEMS.map((item, i) => {
            const isOpen = open === i;
            return (
              <div key={item.q}>
                <button
                  onClick={() => setOpen(isOpen ? null : i)}
                  className="flex w-full items-start justify-between gap-6 py-6 text-left transition-colors hover:text-red-500"
                  aria-expanded={isOpen}
                >
                  <span className="text-[16px] font-semibold text-ink-900">
                    {item.q}
                  </span>
                  <span
                    className={
                      isOpen
                        ? "mt-1 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-red-500 text-white"
                        : "mt-1 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-ink-100 text-ink-600"
                    }
                  >
                    {isOpen ? <Minus size={14} /> : <Plus size={14} />}
                  </span>
                </button>
                {isOpen && (
                  <div className="pb-6 pr-2 text-[14px] leading-relaxed text-ink-600 sm:pr-12">
                    {item.a}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

"use client";

import { useState } from "react";
import { Plus, Minus } from "lucide-react";
import { Eyebrow, SectionTitle } from "./primitives";

const ITEMS = [
  {
    q: "How quickly can I be on a real call?",
    a: "You start in sandbox mode, where calls are made up and nobody is called. Try a demo call there first, and switch sandbox mode off when you want real calls.",
  },
  {
    q: "Does it sound robotic?",
    a: "It is an AI voice. It answers what the other person says instead of reading the same line on every call.",
  },
  {
    q: "What about compliance?",
    a: "Before every call, Callora checks the number against your do-not-call list and its own, and calls only within set hours in that person's local time. When someone clearly asks not to be called again, Callora adds the number to its list. It doesn't check national do-not-call registers; that is up to you. So are having consent and following the laws that apply to your calls, such as TCPA, CASL and PDPA.",
  },
  {
    q: "Can I bring my own data?",
    a: "Yes — CSV upload for leads, and Google Calendar / Outlook integration. The CRM is built in but plays nicely with what you already use.",
  },
  {
    q: "How is this priced?",
    a: "A flat monthly price per plan, with a set number of calls, call minutes and leads. When they are used up, they stop until the next month. You are never charged for more unless you agree first. See the pricing section above.",
  },
];

export function FAQ() {
  const [open, setOpen] = useState<number | null>(0);

  return (
    <section id="faq" className="section-pad border-t border-ink-200 bg-paper">
      <div className="mx-auto max-w-page">
        <div className="mb-14">
          <Eyebrow>05 — FAQ</Eyebrow>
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

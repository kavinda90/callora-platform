"use client";

import { motion } from "framer-motion";
import { Quote } from "lucide-react";

const QUOTES = [
  {
    quote:
      "We replaced two SDRs with one Callora seat. Same booked-meeting count. The transcript search alone is worth the price.",
    author: "Maya Chen",
    role: "Head of Sales · Bluepeak SaaS",
  },
  {
    quote:
      "The AI books meetings on the call. No follow-up tag, no email tag. The conversion lift was immediate.",
    author: "Daniel Rojas",
    role: "Founder · Harborfront Realty",
  },
  {
    quote:
      "Best-time-to-call alone bumped our pickup rate from 18% to 31%. The whole platform pays for itself there.",
    author: "Priya Iyer",
    role: "VP Growth · Cedar HR",
  },
];

export function Testimonials() {
  return (
    <section className="relative py-24 md:py-32 bg-snow">
      <div className="max-w-7xl mx-auto px-6">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.5 }}
          className="text-center max-w-3xl mx-auto mb-14"
        >
          <span className="inline-block text-xs font-semibold tracking-[0.2em] uppercase text-callora-500 mb-4">
            What teams say
          </span>
          <h2 className="font-display text-4xl md:text-5xl font-extrabold tracking-tight text-ink text-balance">
            Sales teams that ship pipeline,
            <br />
            <span className="text-callora-500">not headcount.</span>
          </h2>
        </motion.div>

        <div className="grid md:grid-cols-3 gap-6">
          {QUOTES.map((q, i) => (
            <motion.figure
              key={q.author}
              initial={{ opacity: 0, y: 24 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.5, delay: i * 0.1 }}
              whileHover={{ y: -4 }}
              className="relative p-7 rounded-2xl bg-white border border-mist hover:border-callora-200 hover:shadow-lg transition-all"
            >
              <Quote
                size={28}
                className="text-callora-200 mb-4"
                strokeWidth={2.5}
              />
              <blockquote className="text-base text-ink leading-relaxed">
                &ldquo;{q.quote}&rdquo;
              </blockquote>
              <figcaption className="mt-5 pt-5 border-t border-mist">
                <div className="text-sm font-semibold text-ink">{q.author}</div>
                <div className="text-xs text-steel mt-0.5">{q.role}</div>
              </figcaption>
            </motion.figure>
          ))}
        </div>
      </div>
    </section>
  );
}

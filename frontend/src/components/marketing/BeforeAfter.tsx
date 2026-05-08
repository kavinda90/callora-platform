"use client";

import { motion } from "framer-motion";
import { X, Check } from "lucide-react";

const ROWS = [
  { feature: "Time to first booked meeting", before: "2–3 weeks", after: "Same day" },
  { feature: "Cost per qualified lead", before: "$80–$150", after: "$8–$22" },
  { feature: "SDR ramp time", before: "60–90 days", after: "10 minutes" },
  { feature: "Calls per day per rep", before: "40–60", after: "500+" },
  { feature: "After-hours coverage", before: "0%", after: "24/7" },
  { feature: "Objection handling consistency", before: "Variable", after: "RAG-grounded" },
];

export function BeforeAfter() {
  return (
    <section className="relative py-24 md:py-32 bg-snow">
      <div className="max-w-6xl mx-auto px-6">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.5 }}
          className="text-center max-w-3xl mx-auto mb-14"
        >
          <span className="inline-block text-xs font-semibold tracking-[0.2em] uppercase text-callora-500 mb-4">
            Before vs After
          </span>
          <h2 className="font-display text-4xl md:text-5xl font-extrabold tracking-tight text-ink text-balance">
            What changes when you stop hiring SDRs.
          </h2>
        </motion.div>

        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.5, delay: 0.15 }}
          className="rounded-2xl border border-mist bg-white overflow-hidden shadow-md"
        >
          <div className="grid grid-cols-3 bg-cloud border-b border-mist">
            <div className="px-6 py-4 text-xs font-bold uppercase tracking-wider text-steel">
              Metric
            </div>
            <div className="px-6 py-4 text-xs font-bold uppercase tracking-wider text-steel">
              Hire SDRs
            </div>
            <div className="px-6 py-4 text-xs font-bold uppercase tracking-wider text-callora-500">
              With Callora
            </div>
          </div>
          {ROWS.map((row, i) => (
            <motion.div
              key={row.feature}
              initial={{ opacity: 0, x: -10 }}
              whileInView={{ opacity: 1, x: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.4, delay: i * 0.05 }}
              className="grid grid-cols-3 border-b border-mist last:border-0 hover:bg-callora-50/30 transition-colors"
            >
              <div className="px-6 py-5 text-sm font-medium text-ink">
                {row.feature}
              </div>
              <div className="px-6 py-5 text-sm text-steel flex items-center gap-2">
                <X size={16} className="text-danger shrink-0" />
                {row.before}
              </div>
              <div className="px-6 py-5 text-sm font-semibold text-ink flex items-center gap-2">
                <Check size={16} className="text-success shrink-0" />
                {row.after}
              </div>
            </motion.div>
          ))}
        </motion.div>
      </div>
    </section>
  );
}

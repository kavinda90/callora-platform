"use client";

import { motion } from "framer-motion";
import { Search, Sparkles, PhoneCall, Calendar } from "lucide-react";

const STEPS = [
  {
    icon: Search,
    title: "Discover",
    body: "Tell Callora your ideal customer profile — industry, location, role. We pull matching businesses from Google Places in seconds.",
    accent: "from-info to-info/70",
  },
  {
    icon: Sparkles,
    title: "Qualify",
    body: "Gemini AI scores every lead 0–100 with a plain-language rationale and intent signals. Only warm leads make the dial queue.",
    accent: "from-callora-400 to-callora-600",
  },
  {
    icon: PhoneCall,
    title: "Call",
    body: "Vapi-powered AI agent dials at the predicted best time, handles objections with transcript-grounded RAG, and adapts mid-call.",
    accent: "from-warning to-warning/70",
  },
  {
    icon: Calendar,
    title: "Book",
    body: "When the prospect says yes, the AI books a meeting on your calendar live — no follow-up tag, no \"let me get back to you.\"",
    accent: "from-success to-success/70",
  },
];

export function HowItWorks() {
  return (
    <section id="how-it-works" className="relative py-24 md:py-32 bg-snow">
      <div className="max-w-7xl mx-auto px-6">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.5 }}
          className="text-center max-w-3xl mx-auto mb-20"
        >
          <span className="inline-block text-xs font-semibold tracking-[0.2em] uppercase text-callora-500 mb-4">
            How it works
          </span>
          <h2 className="font-display text-4xl md:text-5xl font-extrabold tracking-tight text-ink leading-tight text-balance">
            From cold list to booked meeting,
            <br />
            <span className="text-callora-500">in four moves.</span>
          </h2>
          <p className="mt-5 text-lg text-steel max-w-2xl mx-auto">
            No SDR hires, no scripts to memorize, no rep coaching. The pipeline
            runs itself — you only show up to close.
          </p>
        </motion.div>

        <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-6">
          {STEPS.map((step, i) => (
            <motion.div
              key={step.title}
              initial={{ opacity: 0, y: 30 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.5, delay: i * 0.1 }}
              whileHover={{ y: -4 }}
              className="group relative"
            >
              <div className="absolute -top-3 left-6 z-10 px-2 py-0.5 rounded-full bg-ink text-white text-[10px] font-bold tabular-nums">
                {String(i + 1).padStart(2, "0")}
              </div>

              <div className="relative h-full p-7 rounded-2xl bg-white border border-mist hover:border-callora-200 hover:shadow-lg transition-all">
                <div
                  className={`w-12 h-12 rounded-xl bg-gradient-to-br ${step.accent} flex items-center justify-center mb-5 shadow-md group-hover:scale-110 transition-transform`}
                >
                  <step.icon size={22} className="text-white" />
                </div>
                <h3 className="font-display text-xl font-bold text-ink mb-2">
                  {step.title}
                </h3>
                <p className="text-sm text-steel leading-relaxed">{step.body}</p>
              </div>
            </motion.div>
          ))}
        </div>
      </div>
    </section>
  );
}

"use client";

import Link from "next/link";
import { motion, useReducedMotion } from "framer-motion";
import { useEffect, useState } from "react";
import { ArrowRight, Phone, Sparkles, Calendar, Search } from "lucide-react";

const ROTATING = [
  "Vancouver dentists",
  "Singapore lawyers",
  "Toronto accountants",
  "Austin SaaS CMOs",
];

const PIPELINE_STEPS = [
  { icon: Search, label: "Discover", caption: "Google Places" },
  { icon: Sparkles, label: "Score", caption: "Gemini AI · 87" },
  { icon: Phone, label: "Call", caption: "Vapi · live" },
  { icon: Calendar, label: "Book", caption: "Tue 10:00 AM" },
];

export function Hero() {
  const [idx, setIdx] = useState(0);
  const reduced = useReducedMotion();

  useEffect(() => {
    const t = setInterval(() => setIdx((i) => (i + 1) % ROTATING.length), 2400);
    return () => clearInterval(t);
  }, []);

  return (
    <section className="relative overflow-hidden gradient-hero-dark text-white pt-32 pb-24 md:pt-40 md:pb-32">
      <div className="absolute inset-0 grid-bg opacity-50" />
      <div className="absolute inset-x-0 top-0 h-[600px] gradient-radial-crimson pointer-events-none" />

      {/* Floating orbs */}
      {!reduced && (
        <>
          <motion.div
            className="absolute -top-20 -left-20 w-[400px] h-[400px] rounded-full blur-3xl"
            style={{ background: "radial-gradient(circle, rgba(231,13,65,0.18) 0%, transparent 70%)" }}
            animate={{ x: [0, 40, 0], y: [0, 30, 0] }}
            transition={{ duration: 18, repeat: Infinity, ease: "easeInOut" }}
          />
          <motion.div
            className="absolute -bottom-32 -right-24 w-[500px] h-[500px] rounded-full blur-3xl"
            style={{ background: "radial-gradient(circle, rgba(59,130,246,0.10) 0%, transparent 70%)" }}
            animate={{ x: [0, -30, 0], y: [0, -20, 0] }}
            transition={{ duration: 22, repeat: Infinity, ease: "easeInOut" }}
          />
        </>
      )}

      <div className="relative z-10 max-w-7xl mx-auto px-6">
        <div className="max-w-4xl mx-auto text-center">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5 }}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full border border-slate bg-graphite/60 backdrop-blur-sm text-xs font-medium text-mist mb-8"
          >
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full rounded-full bg-callora-500 opacity-75 animate-ping" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-callora-500" />
            </span>
            <span>The AI sales rep that doesn&apos;t sleep</span>
          </motion.div>

          <motion.h1
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6, delay: 0.1 }}
            className="font-display text-5xl md:text-7xl lg:text-[88px] font-extrabold tracking-tight leading-[1.02] text-balance"
          >
            Calls that close.
            <br />
            <span className="relative inline-block">
              <span className="bg-clip-text text-transparent bg-gradient-to-r from-callora-300 via-callora-500 to-callora-400">
                Pipeline that builds itself.
              </span>
            </span>
          </motion.h1>

          <motion.p
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.25 }}
            className="mt-6 text-lg md:text-xl text-mist max-w-2xl mx-auto text-balance"
          >
            Callora finds your ideal prospects, qualifies them with AI, and books
            meetings on your behalf. You only speak to leads who are already
            interested.
          </motion.p>

          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.4, delay: 0.4 }}
            className="mt-4 h-7 flex items-center justify-center text-sm md:text-base text-fog"
          >
            <span>Built for&nbsp;</span>
            <span className="relative inline-block w-44 md:w-56 text-left">
              {ROTATING.map((label, i) => (
                <motion.span
                  key={label}
                  className="absolute inset-0 font-semibold text-callora-400"
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: i === idx ? 1 : 0, y: i === idx ? 0 : -10 }}
                  transition={{ duration: 0.4 }}
                >
                  {label}
                </motion.span>
              ))}
            </span>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.5 }}
            className="mt-10 flex flex-col sm:flex-row items-center justify-center gap-3"
          >
            <Link
              href="/register"
              className="group relative inline-flex items-center gap-2 px-7 py-3.5 text-base font-semibold text-white bg-callora-500 rounded-full overflow-hidden shadow-glow-lg hover:shadow-[0_12px_40px_-4px_rgba(231,13,65,0.5)] transition-shadow"
            >
              <span className="absolute inset-0 bg-gradient-to-r from-callora-600 to-callora-500 opacity-0 group-hover:opacity-100 transition-opacity" />
              <span className="relative">Start in sandbox — free</span>
              <ArrowRight size={18} className="relative group-hover:translate-x-0.5 transition-transform" />
            </Link>
            <a
              href="#how-it-works"
              className="inline-flex items-center gap-2 px-7 py-3.5 text-base font-semibold text-white border border-slate bg-graphite/40 backdrop-blur-sm rounded-full hover:bg-graphite/80 hover:border-steel transition-all"
            >
              See how it works
            </a>
          </motion.div>

          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.5, delay: 0.7 }}
            className="mt-6 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-sm text-fog"
          >
            <span className="flex items-center gap-1.5">
              <Check /> 14-day trial
            </span>
            <span className="flex items-center gap-1.5">
              <Check /> No credit card
            </span>
            <span className="flex items-center gap-1.5">
              <Check /> Cancel anytime
            </span>
          </motion.div>
        </div>

        {/* Animated pipeline visual */}
        <motion.div
          initial={{ opacity: 0, y: 40 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.6 }}
          className="mt-20 max-w-5xl mx-auto"
        >
          <PipelineVisual />
        </motion.div>
      </div>
    </section>
  );
}

function PipelineVisual() {
  return (
    <div className="relative rounded-2xl border border-slate bg-graphite/70 backdrop-blur-sm p-6 md:p-10 shadow-2xl">
      {/* Connection line */}
      <svg
        className="absolute left-0 right-0 top-1/2 -translate-y-1/2 w-full h-12 hidden md:block pointer-events-none"
        viewBox="0 0 100 12"
        preserveAspectRatio="none"
      >
        <line
          x1="0"
          x2="100"
          y1="6"
          y2="6"
          stroke="url(#flow)"
          strokeWidth="0.4"
          strokeDasharray="2 2"
        />
        <defs>
          <linearGradient id="flow" x1="0%" x2="100%">
            <stop offset="0%" stopColor="#5A5A6B" />
            <stop offset="50%" stopColor="#E70D41" />
            <stop offset="100%" stopColor="#5A5A6B" />
          </linearGradient>
        </defs>
      </svg>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 md:gap-6 relative">
        {PIPELINE_STEPS.map((step, i) => (
          <motion.div
            key={step.label}
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, delay: 0.8 + i * 0.15 }}
            className="relative flex flex-col items-center text-center"
          >
            <div className="relative">
              <motion.div
                className="absolute inset-0 rounded-2xl bg-callora-500/30 blur-xl"
                animate={{ opacity: [0.3, 0.7, 0.3] }}
                transition={{
                  duration: 2.4,
                  repeat: Infinity,
                  delay: i * 0.6,
                }}
              />
              <div className="relative w-14 h-14 rounded-2xl bg-gradient-to-br from-callora-500 to-callora-700 flex items-center justify-center shadow-lg">
                <step.icon size={22} className="text-white" />
              </div>
            </div>
            <div className="mt-4 text-sm font-semibold text-white">
              {step.label}
            </div>
            <div className="mt-1 text-xs text-fog font-mono">{step.caption}</div>
          </motion.div>
        ))}
      </div>

      {/* Stats footer */}
      <div className="mt-10 pt-6 border-t border-slate grid grid-cols-3 gap-4 text-center">
        {[
          { value: "247", label: "Calls today", suffix: "" },
          { value: "38", label: "Qualified", suffix: "" },
          { value: "12", label: "Booked", suffix: "" },
        ].map((stat, i) => (
          <motion.div
            key={stat.label}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 1.2 + i * 0.1 }}
          >
            <div className="text-3xl font-extrabold text-white tabular-nums">
              {stat.value}
              <span className="text-callora-400">{stat.suffix}</span>
            </div>
            <div className="text-xs text-fog mt-1 uppercase tracking-wider">
              {stat.label}
            </div>
          </motion.div>
        ))}
      </div>
    </div>
  );
}

function Check() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      className="text-callora-400"
    >
      <path d="M5 12l5 5L20 7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

"use client";

import Link from "next/link";
import { motion } from "framer-motion";
import { ArrowRight } from "lucide-react";

export function CTABanner() {
  return (
    <section className="relative py-24 md:py-32 bg-snow">
      <div className="max-w-6xl mx-auto px-6">
        <motion.div
          initial={{ opacity: 0, y: 30 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.6 }}
          className="relative overflow-hidden rounded-3xl gradient-hero-dark border border-slate p-10 md:p-16 text-center"
        >
          <div className="absolute inset-0 grid-bg opacity-40" />
          <div className="absolute inset-x-0 top-0 h-full gradient-radial-crimson pointer-events-none" />

          <motion.div
            className="absolute -top-32 left-1/2 -translate-x-1/2 w-[600px] h-[600px] rounded-full blur-3xl opacity-30"
            style={{
              background:
                "radial-gradient(circle, rgba(231,13,65,0.5) 0%, transparent 70%)",
            }}
            animate={{ scale: [1, 1.1, 1] }}
            transition={{ duration: 6, repeat: Infinity, ease: "easeInOut" }}
          />

          <div className="relative">
            <h2 className="font-display text-4xl md:text-6xl font-extrabold tracking-tight text-white text-balance leading-tight">
              Ready to put your AI sales rep
              <br />
              <span className="bg-clip-text text-transparent bg-gradient-to-r from-callora-300 to-callora-500">
                on the phones?
              </span>
            </h2>
            <p className="mt-6 text-lg text-mist max-w-2xl mx-auto">
              Start in sandbox. Validate end-to-end on synthetic calls. Flip to
              live in one click — no card needed.
            </p>

            <div className="mt-10 flex flex-col sm:flex-row items-center justify-center gap-3">
              <Link
                href="/register"
                className="group inline-flex items-center gap-2 px-8 py-4 text-base font-semibold text-white bg-callora-500 rounded-full shadow-glow-lg hover:bg-callora-600 transition-colors"
              >
                Start free trial
                <ArrowRight
                  size={18}
                  className="group-hover:translate-x-0.5 transition-transform"
                />
              </Link>
              <Link
                href="/contact"
                className="inline-flex items-center gap-2 px-8 py-4 text-base font-semibold text-white border border-slate bg-graphite/50 backdrop-blur-sm rounded-full hover:bg-graphite/80 hover:border-steel transition-all"
              >
                Talk to sales
              </Link>
            </div>
          </div>
        </motion.div>
      </div>
    </section>
  );
}

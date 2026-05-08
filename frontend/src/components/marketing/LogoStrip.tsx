"use client";

import { motion } from "framer-motion";

const LOGOS = [
  "Acme Dental",
  "Maple CPA",
  "Northwood Legal",
  "Harborfront Realty",
  "Bluepeak SaaS",
  "Westside Auto",
  "Cedar HR",
  "Linden Capital",
];

export function LogoStrip() {
  return (
    <section className="relative bg-snow border-y border-mist py-12 overflow-hidden">
      <div className="max-w-7xl mx-auto px-6">
        <motion.p
          initial={{ opacity: 0 }}
          whileInView={{ opacity: 1 }}
          viewport={{ once: true }}
          transition={{ duration: 0.4 }}
          className="text-center text-xs font-semibold tracking-[0.2em] uppercase text-fog mb-8"
        >
          Trusted by sales teams across North America &amp; APAC
        </motion.p>

        <div className="relative">
          <div className="absolute left-0 top-0 bottom-0 w-24 bg-gradient-to-r from-snow to-transparent z-10 pointer-events-none" />
          <div className="absolute right-0 top-0 bottom-0 w-24 bg-gradient-to-l from-snow to-transparent z-10 pointer-events-none" />

          <div className="flex animate-marquee whitespace-nowrap gap-12">
            {[...LOGOS, ...LOGOS].map((name, i) => (
              <div
                key={`${name}-${i}`}
                className="flex items-center gap-2 text-fog text-lg font-semibold tracking-tight whitespace-nowrap shrink-0 hover:text-steel transition-colors"
              >
                <span className="w-2 h-2 rounded-full bg-mist" />
                {name}
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

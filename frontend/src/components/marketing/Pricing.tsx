"use client";

import Link from "next/link";
import { motion } from "framer-motion";
import { Check } from "lucide-react";

const TIERS = [
  {
    name: "Starter",
    price: 199,
    blurb: "For founders running their own outbound.",
    features: [
      "500 calls / month",
      "1 user, 1 campaign",
      "Cold email — 2,000 sends",
      "Built-in CRM",
      "Email support",
    ],
    cta: "Start free trial",
    ctaHref: "/register?plan=starter",
    highlighted: false,
  },
  {
    name: "Pro",
    price: 599,
    blurb: "For sales teams of 2–10 reps.",
    features: [
      "2,500 calls / month",
      "Unlimited users & campaigns",
      "Cold email — 15,000 sends",
      "Calling intelligence (RAG, A/B prompts)",
      "GoHighLevel + calendar sync",
      "Priority support",
    ],
    cta: "Start free trial",
    ctaHref: "/register?plan=pro",
    highlighted: true,
  },
  {
    name: "Enterprise",
    price: null,
    blurb: "Volume, dedicated numbers, custom SLA.",
    features: [
      "Unlimited calls (PAYG)",
      "Dedicated number pool",
      "Custom Vapi assistants",
      "SOC2-aligned controls",
      "Dedicated success engineer",
    ],
    cta: "Talk to sales",
    ctaHref: "/contact",
    highlighted: false,
  },
];

export function Pricing({ showHeading = true }: { showHeading?: boolean } = {}) {
  return (
    <section id="pricing" className="relative py-24 md:py-32 bg-cloud">
      <div className="max-w-7xl mx-auto px-6">
        {showHeading && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.5 }}
            className="text-center max-w-3xl mx-auto mb-16"
          >
            <span className="inline-block text-xs font-semibold tracking-[0.2em] uppercase text-callora-500 mb-4">
              Pricing
            </span>
            <h2 className="font-display text-4xl md:text-5xl font-extrabold tracking-tight text-ink text-balance">
              Cheaper than one SDR.
              <br />
              <span className="text-callora-500">Works 24/7.</span>
            </h2>
            <p className="mt-5 text-lg text-steel">
              Every plan starts in sandbox — test on synthetic calls before you
              spend a dollar.
            </p>
          </motion.div>
        )}

        <div className="grid md:grid-cols-3 gap-6 max-w-6xl mx-auto">
          {TIERS.map((tier, i) => (
            <motion.div
              key={tier.name}
              initial={{ opacity: 0, y: 30 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.5, delay: i * 0.1 }}
              whileHover={{ y: -6 }}
              className={`relative rounded-2xl p-8 border transition-all ${
                tier.highlighted
                  ? "bg-ink text-white border-callora-500 shadow-glow-lg"
                  : "bg-white border-mist hover:border-callora-200 hover:shadow-xl"
              }`}
            >
              {tier.highlighted && (
                <div className="absolute -top-3 left-1/2 -translate-x-1/2 px-3 py-1 rounded-full bg-callora-500 text-white text-[11px] font-bold uppercase tracking-wider">
                  Most popular
                </div>
              )}

              <div className="mb-6">
                <h3 className="font-display text-xl font-bold mb-2">
                  {tier.name}
                </h3>
                <p
                  className={`text-sm ${tier.highlighted ? "text-mist" : "text-steel"}`}
                >
                  {tier.blurb}
                </p>
              </div>

              <div className="mb-7">
                {tier.price !== null ? (
                  <div className="flex items-baseline gap-1">
                    <span className="text-5xl font-extrabold tabular-nums">
                      ${tier.price}
                    </span>
                    <span
                      className={`text-sm ${tier.highlighted ? "text-mist" : "text-fog"}`}
                    >
                      /month
                    </span>
                  </div>
                ) : (
                  <div className="text-3xl font-extrabold">Custom</div>
                )}
              </div>

              <Link
                href={tier.ctaHref}
                className={`block w-full text-center py-3 rounded-full font-semibold mb-7 transition-colors ${
                  tier.highlighted
                    ? "bg-callora-500 text-white hover:bg-callora-600"
                    : "bg-ink text-white hover:bg-graphite"
                }`}
              >
                {tier.cta}
              </Link>

              <ul className="space-y-3">
                {tier.features.map((f) => (
                  <li key={f} className="flex items-start gap-2 text-sm">
                    <Check
                      size={16}
                      className={`shrink-0 mt-0.5 ${tier.highlighted ? "text-callora-400" : "text-callora-500"}`}
                    />
                    <span
                      className={tier.highlighted ? "text-mist" : "text-steel"}
                    >
                      {f}
                    </span>
                  </li>
                ))}
              </ul>
            </motion.div>
          ))}
        </div>
      </div>
    </section>
  );
}

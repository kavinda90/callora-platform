"use client";

import { motion } from "framer-motion";
import { Shield, Lock, FileCheck, Globe } from "lucide-react";

const ITEMS = [
  { icon: Shield, label: "SOC2-aligned", body: "Tenant isolation enforced at every query." },
  { icon: Lock, label: "Encrypted at rest", body: "AWS Secrets Manager, AES-256 backups." },
  { icon: FileCheck, label: "DNC + suppression", body: "Platform-wide scrub before every dial." },
  { icon: Globe, label: "CASL · PDPA · TCPA", body: "Consent logging built in." },
];

export function Compliance() {
  return (
    <section id="compliance" className="relative py-20 bg-snow border-y border-mist">
      <div className="max-w-7xl mx-auto px-6">
        <motion.p
          initial={{ opacity: 0 }}
          whileInView={{ opacity: 1 }}
          viewport={{ once: true }}
          className="text-center text-xs font-semibold tracking-[0.2em] uppercase text-fog mb-10"
        >
          Trust &amp; compliance
        </motion.p>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-6">
          {ITEMS.map((item, i) => (
            <motion.div
              key={item.label}
              initial={{ opacity: 0, y: 16 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.4, delay: i * 0.08 }}
              className="flex flex-col items-center text-center"
            >
              <div className="w-12 h-12 rounded-xl bg-callora-50 text-callora-500 flex items-center justify-center mb-3">
                <item.icon size={20} />
              </div>
              <div className="font-semibold text-ink text-sm">{item.label}</div>
              <div className="text-xs text-steel mt-1">{item.body}</div>
            </motion.div>
          ))}
        </div>
      </div>
    </section>
  );
}

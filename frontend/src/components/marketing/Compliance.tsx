import { Shield, Lock, FileCheck, Globe } from "lucide-react";
import { Eyebrow } from "./primitives";

const ITEMS = [
  { icon: Shield, label: "SOC2-aligned", body: "Tenant isolation enforced at every query." },
  { icon: Lock, label: "Encrypted at rest", body: "AWS Secrets Manager, AES-256 backups." },
  { icon: FileCheck, label: "DNC + suppression", body: "Platform-wide scrub before every dial." },
  { icon: Globe, label: "CASL · PDPA · TCPA", body: "Consent logging built in." },
];

export function Compliance() {
  return (
    <section
      id="compliance"
      className="border-t border-ink-200 bg-white"
      style={{
        paddingTop: "72px",
        paddingBottom: "72px",
        paddingLeft: "var(--gutter)",
        paddingRight: "var(--gutter)",
      }}
    >
      <div className="mx-auto max-w-page">
        <div className="mb-10 flex justify-center">
          <Eyebrow tone="ink">Trust &amp; compliance</Eyebrow>
        </div>
        <div className="grid grid-cols-2 gap-x-8 gap-y-10 md:grid-cols-4">
          {ITEMS.map((item) => (
            <div key={item.label} className="flex flex-col items-start">
              <item.icon size={28} strokeWidth={1.75} className="text-ink-900" />
              <div className="mt-4 text-[14px] font-semibold text-ink-900">
                {item.label}
              </div>
              <div className="mt-1 text-[13px] leading-snug text-ink-600">
                {item.body}
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

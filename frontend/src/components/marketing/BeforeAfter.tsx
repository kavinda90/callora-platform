import { X, Check } from "lucide-react";
import { Section, SectionHead, MonoCap } from "./primitives";
import { Reveal } from "./Reveal";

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
    <Section surface="paper">
      <Reveal>
        <SectionHead
          eyebrow="03 — Before vs After"
          title="What changes when you stop hiring SDRs."
        />
      </Reveal>

      {/* Desktop: 3-col table */}
      <Reveal className="hidden md:block">
        <div className="overflow-hidden rounded-2xl border border-ink-200 bg-white">
        <div className="grid grid-cols-3 border-b border-ink-200 bg-ink-50">
          <div className="px-6 py-4">
            <MonoCap>Metric</MonoCap>
          </div>
          <div className="px-6 py-4">
            <MonoCap>Hire SDRs</MonoCap>
          </div>
          <div className="px-6 py-4">
            <span
              className="font-mono uppercase text-red-500"
              style={{ fontSize: "10.5px", letterSpacing: "0.1em" }}
            >
              With Callora
            </span>
          </div>
        </div>
        {ROWS.map((row) => (
          <div
            key={row.feature}
            className="grid grid-cols-3 border-t border-ink-100 transition-colors first:border-t-0 hover:bg-ink-50"
          >
            <div className="px-6 py-[14px] text-[13.5px] font-semibold text-ink-900">
              {row.feature}
            </div>
            <div className="flex items-center gap-2 px-6 py-[14px] text-[13.5px] text-ink-600">
              <X size={15} strokeWidth={1.75} className="shrink-0 text-ink-400" />
              {row.before}
            </div>
            <div className="flex items-center gap-2 px-6 py-[14px] text-[13.5px] font-semibold text-ink-900">
              <Check size={15} strokeWidth={2} className="shrink-0 text-success" />
              {row.after}
            </div>
          </div>
        ))}
        </div>
      </Reveal>

      {/* Mobile: stacked cards, one per row */}
      <div className="space-y-3 md:hidden">
        {ROWS.map((row, i) => (
          <Reveal key={row.feature} delay={i * 0.05}>
          <div
            className="overflow-hidden rounded-2xl border border-ink-200 bg-white"
          >
            <div className="border-b border-ink-200 bg-ink-50 px-5 py-3">
              <div className="text-[14px] font-semibold text-ink-900">
                {row.feature}
              </div>
            </div>
            <dl className="divide-y divide-ink-100">
              <div className="flex items-start justify-between gap-4 px-5 py-3">
                <dt>
                  <MonoCap>Hire SDRs</MonoCap>
                </dt>
                <dd className="flex items-center gap-2 text-right text-[13.5px] text-ink-600">
                  <X size={14} strokeWidth={1.75} className="shrink-0 text-ink-400" />
                  {row.before}
                </dd>
              </div>
              <div className="flex items-start justify-between gap-4 px-5 py-3">
                <dt>
                  <span
                    className="font-mono uppercase text-red-500"
                    style={{ fontSize: "10.5px", letterSpacing: "0.1em" }}
                  >
                    With Callora
                  </span>
                </dt>
                <dd className="flex items-center gap-2 text-right text-[13.5px] font-semibold text-ink-900">
                  <Check size={14} strokeWidth={2} className="shrink-0 text-success" />
                  {row.after}
                </dd>
              </div>
            </dl>
          </div>
          </Reveal>
        ))}
      </div>

      <Reveal>
        <p
          className="mt-6 text-center font-mono text-ink-400"
          style={{ fontSize: "11px", letterSpacing: "0.04em" }}
        >
          * Illustrative comparison. Actual savings depend on your team size,
          industry, and cost-per-lead baseline.
        </p>
      </Reveal>
    </Section>
  );
}

import { Search, Sparkles, PhoneCall, Calendar } from "lucide-react";
import { Section, SectionHead, MonoCap } from "./primitives";
import { Reveal } from "./Reveal";

const STEPS = [
  {
    icon: Search,
    title: "Discover",
    body: "Tell Callora your ideal customer profile — industry, geography, role. We pull matching businesses from verified business directories and enrich them in seconds.",
  },
  {
    icon: Sparkles,
    title: "Qualify",
    body: "Our AI scores every lead 0–100 with a plain-language rationale and live intent signals. Only warm prospects make the dial queue.",
  },
  {
    icon: PhoneCall,
    title: "Call",
    body: "Our AI voice agent dials at the predicted best time, handles objections using your past winning conversations as context, and adapts mid-call.",
  },
  {
    icon: Calendar,
    title: "Book",
    body: "When the prospect says yes, the AI books a meeting on your calendar live — no follow-up tag, no “let me get back to you.”",
  },
];

export function HowItWorks() {
  return (
    <Section id="how-it-works" surface="paper">
      <Reveal>
        <SectionHead
          eyebrow="01 — How it works"
          title={
            <>
              From cold list to booked meeting,
              <br />
              in four moves.
            </>
          }
          lead="No SDR hires, no scripts to memorize, no rep coaching. The pipeline runs itself — your team only shows up to close."
        />
      </Reveal>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-4">
        {STEPS.map((step, i) => (
          <Reveal key={step.title} delay={i * 0.08}>
            <article className="h-full rounded-2xl border border-ink-200 bg-white p-7 transition-shadow duration-300 hover:shadow-card">
              <div className="flex items-start justify-between">
                <step.icon
                  size={28}
                  strokeWidth={1.75}
                  className="text-ink-900 transition-transform duration-300 group-hover:scale-110"
                />
                <MonoCap>{String(i + 1).padStart(2, "0")}</MonoCap>
              </div>
              <h3
                className="mt-7 font-sans font-semibold text-ink-900"
                style={{ fontSize: "22px", letterSpacing: "-0.014em" }}
              >
                {step.title}
              </h3>
              <p
                className="mt-2 text-ink-600"
                style={{ fontSize: "14px", lineHeight: 1.6 }}
              >
                {step.body}
              </p>
            </article>
          </Reveal>
        ))}
      </div>
    </Section>
  );
}

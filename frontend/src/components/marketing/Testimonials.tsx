import { Quote } from "lucide-react";
import { Section, SectionHead } from "./primitives";
import { Reveal } from "./Reveal";

const QUOTES = [
  {
    quote:
      "We replaced two SDRs with one Callora seat. Same booked-meeting count. The transcript search alone is worth the price.",
    author: "Maya Chen",
    role: "Head of Sales · Bluepeak SaaS",
    initials: "MC",
  },
  {
    quote:
      "The AI books meetings on the call. No follow-up tag, no email tag. The conversion lift was immediate.",
    author: "Daniel Rojas",
    role: "Founder · Harborfront Realty",
    initials: "DR",
  },
  {
    quote:
      "Best-time-to-call alone bumped our pickup rate from 18% to 31%. The whole platform pays for itself there.",
    author: "Priya Iyer",
    role: "VP Growth · Cedar HR",
    initials: "PI",
  },
];

export function Testimonials() {
  return (
    <Section surface="paper">
      <Reveal>
        <SectionHead
          eyebrow="06 — What teams say"
          title={
            <>
              Sales teams that ship pipeline,
              <br />
              not headcount.
            </>
          }
        />
      </Reveal>

      <div className="grid gap-6 md:grid-cols-3">
        {QUOTES.map((q, i) => (
          <Reveal key={q.author} delay={i * 0.08}>
            <figure className="flex h-full flex-col rounded-2xl border border-ink-200 bg-white p-7 transition-shadow duration-300 hover:shadow-card">
              <Quote
                size={22}
                strokeWidth={1.75}
                className="text-red-500"
              />
              <blockquote
                className="mt-5 text-ink-900"
                style={{ fontSize: "16px", lineHeight: 1.55 }}
              >
                {q.quote}
              </blockquote>
              <figcaption className="mt-auto flex items-center gap-3 border-t border-ink-100 pt-5">
                <span
                  aria-hidden
                  className="grid h-9 w-9 place-items-center rounded-full bg-red-100 text-red-700"
                  style={{ fontSize: "12px", fontWeight: 600 }}
                >
                  {q.initials}
                </span>
                <span>
                  <span className="block text-[13px] font-semibold text-ink-900">
                    {q.author}
                  </span>
                  <span className="block text-[11.5px] text-ink-500">
                    {q.role}
                  </span>
                </span>
              </figcaption>
            </figure>
          </Reveal>
        ))}
      </div>
    </Section>
  );
}

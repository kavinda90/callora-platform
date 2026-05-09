import { Check } from "lucide-react";
import { BtnLink, Section, SectionHead } from "./primitives";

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
    <Section id="pricing" surface="white">
      {showHeading && (
        <SectionHead
          eyebrow="04 — Pricing"
          title={
            <>
              Cheaper than one SDR.
              <br />
              Works 24/7.
            </>
          }
          lead="Every plan starts in sandbox — test on synthetic calls before you spend a dollar."
        />
      )}

      <div className="mx-auto grid max-w-[1080px] gap-6 md:grid-cols-3">
        {TIERS.map((tier) => (
          <article
            key={tier.name}
            className={
              tier.highlighted
                ? "relative rounded-2xl border-2 border-red-500 bg-paper p-8"
                : "relative rounded-2xl border border-ink-200 bg-paper p-8"
            }
          >
            {tier.highlighted && (
              <div
                className="absolute -top-3 left-7 rounded-md bg-red-500 px-2.5 py-1 font-mono uppercase text-white"
                style={{ fontSize: "10px", letterSpacing: "0.12em" }}
              >
                Most popular
              </div>
            )}
            <h3
              className="font-sans font-semibold text-ink-900"
              style={{ fontSize: "22px", letterSpacing: "-0.014em" }}
            >
              {tier.name}
            </h3>
            <p className="mt-2 text-[14px] text-ink-600">{tier.blurb}</p>

            <div className="mt-6">
              {tier.price !== null ? (
                <div className="flex items-baseline gap-1">
                  <span
                    className="font-sans font-bold tabular-nums text-ink-900"
                    style={{ fontSize: "44px", letterSpacing: "-0.022em", lineHeight: 1 }}
                  >
                    ${tier.price}
                  </span>
                  <span className="text-[13px] text-ink-500">/month</span>
                </div>
              ) : (
                <div
                  className="font-sans font-bold text-ink-900"
                  style={{ fontSize: "30px", letterSpacing: "-0.022em" }}
                >
                  Custom
                </div>
              )}
            </div>

            <BtnLink
              href={tier.ctaHref}
              variant={tier.highlighted ? "red" : "outline"}
              shape="square"
              className="mt-7 w-full justify-center"
            >
              {tier.cta}
            </BtnLink>

            <ul className="mt-7 space-y-3">
              {tier.features.map((f) => (
                <li key={f} className="flex items-start gap-2 text-[14px]">
                  <Check
                    size={16}
                    strokeWidth={2}
                    className="mt-0.5 shrink-0 text-red-500"
                  />
                  <span className="text-ink-700">{f}</span>
                </li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </Section>
  );
}

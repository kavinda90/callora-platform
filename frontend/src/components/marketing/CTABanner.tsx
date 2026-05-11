import Image from "next/image";
import { ArrowRight } from "lucide-react";
import { BtnLink } from "./primitives";
import { Reveal, Words } from "./Reveal";

const HEADLINE_WORDS = [
  [
    { text: "Ready" },
    { text: "to" },
    { text: "put" },
    { text: "your" },
    { text: "AI" },
    { text: "sales" },
    { text: "rep" },
  ],
  [
    { text: "on", className: "text-red-400" },
    { text: "the", className: "text-red-400" },
    { text: "phones?", className: "text-red-400" },
  ],
];

export function CTABanner() {
  return (
    <section className="border-t border-ink-200 bg-paper section-pad">
      <div className="mx-auto max-w-page">
        <Reveal>
        <div className="relative overflow-hidden rounded-3xl bg-ink-950 text-paper md:[aspect-ratio:24/9] md:min-h-[320px]">
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 billboard-glow"
          />
          <div className="relative z-10 flex h-full w-full flex-col items-start justify-between gap-8 px-7 py-10 sm:px-10 md:flex-row md:items-center md:gap-[5%] md:px-[6%] md:py-0">
            <div className="max-w-[640px]">
              <h3
                className="font-sans font-bold"
                style={{
                  fontSize: "clamp(28px, 5vw, 76px)",
                  lineHeight: 0.95,
                  letterSpacing: "-0.04em",
                }}
              >
                <Words groups={HEADLINE_WORDS} perLetter={0.025} />
              </h3>
              <div className="mt-6 flex flex-col items-stretch gap-3 sm:flex-row sm:flex-wrap sm:items-center">
                <BtnLink
                  href="/register"
                  variant="red"
                  shape="pill"
                  size="lg"
                  className="justify-center sm:justify-start"
                >
                  Start free trial
                  <ArrowRight size={16} strokeWidth={2} />
                </BtnLink>
                <BtnLink
                  href="mailto:hello@callora.com"
                  variant="paper"
                  shape="pill"
                  size="lg"
                  className="justify-center sm:justify-start"
                >
                  Talk to sales
                </BtnLink>
              </div>
            </div>
            <Image
              src="/callora-icon-white.png"
              alt=""
              width={180}
              height={180}
              className="hidden h-auto w-[clamp(80px,12vw,180px)] md:block"
            />
          </div>
        </div>
        </Reveal>
      </div>
    </section>
  );
}

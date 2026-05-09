import Image from "next/image";
import { ArrowRight } from "lucide-react";
import { BtnLink, Container } from "./primitives";

const META = [
  { label: "Built for", value: "Outbound sales teams" },
  { label: "Stack", value: "Calls · Cold email · CRM" },
  { label: "Pricing", value: "From $199 / month" },
  { label: "Trust", value: "SOC2-aligned · DNC scrubbed" },
];

export function Hero() {
  return (
    <section className="relative overflow-hidden bg-ink-950 text-paper">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-[-20%] -bottom-[40%] top-auto h-[70%] hero-glow"
      />
      <div
        className="relative mx-auto w-full max-w-page gutter-x"
        style={{ paddingTop: "clamp(120px, 14vw, 168px)", paddingBottom: "96px" }}
      >
        <Image
          src="/callora-icon.png"
          alt=""
          width={220}
          height={220}
          priority
          className="mb-11 h-auto w-[220px]"
          style={{ filter: "drop-shadow(0 24px 60px rgba(232,12,64,0.35))" }}
        />
        <h1
          className="font-sans font-bold text-paper"
          style={{
            fontSize: "clamp(56px, 9vw, 128px)",
            lineHeight: 0.95,
            letterSpacing: "-0.045em",
          }}
        >
          The voice of{" "}
          <em
            className="text-red-400"
            style={{ fontStyle: "normal" }}
          >
            connection.
          </em>
        </h1>
        <p
          className="mt-8 text-ink-300"
          style={{
            fontSize: "clamp(16px, 1.5vw, 20px)",
            lineHeight: 1.55,
            maxWidth: "56ch",
          }}
        >
          Callora finds your ideal prospects, qualifies them with AI, and books
          meetings on your behalf — so your team only speaks to leads who are
          already interested.
        </p>

        <div className="mt-9 flex flex-wrap items-center gap-3">
          <BtnLink href="/register" variant="red" shape="pill" size="lg">
            Start in sandbox — free
            <ArrowRight size={16} strokeWidth={2} />
          </BtnLink>
          <BtnLink
            href="#how-it-works"
            variant="ghost"
            shape="pill"
            size="lg"
            className="text-paper hover:text-paper opacity-90 hover:opacity-100"
          >
            See how it works
          </BtnLink>
        </div>

        <div className="mt-16 flex flex-wrap gap-x-14 gap-y-8">
          {META.map((m) => (
            <div key={m.label}>
              <div
                className="font-mono uppercase text-ink-400"
                style={{ fontSize: "12px", letterSpacing: "0.04em" }}
              >
                {m.label}
              </div>
              <div
                className="mt-1 font-sans text-paper"
                style={{ fontSize: "17px", fontWeight: 500, letterSpacing: "-0.01em" }}
              >
                {m.value}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Bottom hairline so the next paper section reads cleanly */}
      <div className="relative h-px w-full bg-ink-900" />
    </section>
  );
}

import Image from "next/image";
import { ArrowRight } from "lucide-react";
import { BtnLink } from "./primitives";

export function CTABanner() {
  return (
    <section className="border-t border-ink-200 bg-paper section-pad">
      <div className="mx-auto max-w-page">
        <div
          className="relative overflow-hidden rounded-3xl bg-ink-950 text-paper"
          style={{ aspectRatio: "24 / 9", minHeight: "320px" }}
        >
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 billboard-glow"
          />
          <div className="relative z-10 flex h-full w-full items-center justify-between gap-[5%] px-[6%]">
            <div className="max-w-[16ch]">
              <h3
                className="font-sans font-bold"
                style={{
                  fontSize: "clamp(28px, 5vw, 76px)",
                  lineHeight: 0.95,
                  letterSpacing: "-0.04em",
                }}
              >
                Ready to put your AI sales rep{" "}
                <em className="text-red-400" style={{ fontStyle: "normal" }}>
                  on the phones?
                </em>
              </h3>
              <div className="mt-6 flex flex-wrap items-center gap-3">
                <BtnLink href="/register" variant="red" shape="pill" size="lg">
                  Start free trial
                  <ArrowRight size={16} strokeWidth={2} />
                </BtnLink>
                <BtnLink
                  href="/contact"
                  variant="paper"
                  shape="pill"
                  size="lg"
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
      </div>
    </section>
  );
}

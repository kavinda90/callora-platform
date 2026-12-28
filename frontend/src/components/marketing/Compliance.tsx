import { Shield, Clock, FileCheck, PhoneOff } from "lucide-react";
import { Eyebrow } from "./primitives";
import { Reveal } from "./Reveal";

const ITEMS = [
  { icon: Shield, label: "Kept apart", body: "Your data is kept apart from other customers' data." },
  { icon: FileCheck, label: "Do-not-call lists", body: "Yours and ours, checked before every call." },
  { icon: Clock, label: "Calling hours", body: "Calls only within set local hours." },
  { icon: PhoneOff, label: "Opt-outs", body: "Someone who clearly asks not to be called again is added to the list." },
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
        <Reveal>
          <div className="mb-10 flex justify-center">
            <Eyebrow tone="ink">05 — Trust &amp; compliance</Eyebrow>
          </div>
        </Reveal>
        <div className="grid grid-cols-2 gap-x-8 gap-y-10 md:grid-cols-4">
          {ITEMS.map((item, i) => (
            <Reveal key={item.label} delay={i * 0.06}>
              <div className="flex flex-col items-start">
                <item.icon size={28} strokeWidth={1.75} className="text-ink-900" />
                <div className="mt-4 text-[14px] font-semibold text-ink-900">
                  {item.label}
                </div>
                <div className="mt-1 text-[13px] leading-snug text-ink-600">
                  {item.body}
                </div>
              </div>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}

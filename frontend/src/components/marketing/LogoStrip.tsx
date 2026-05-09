"use client";

const INDUSTRIES = [
  "Dentists",
  "Accountants",
  "Law firms",
  "Real estate",
  "SaaS CMOs",
  "Auto dealers",
  "HR consultancies",
  "Investment firms",
];

export function LogoStrip() {
  return (
    <section className="relative overflow-hidden border-t border-ink-200 bg-paper py-14">
      <div className="mx-auto max-w-page gutter-x">
        <p
          className="mb-8 text-center font-mono uppercase text-ink-500"
          style={{ fontSize: "11px", letterSpacing: "0.14em" }}
        >
          Built for outbound teams across
        </p>

        <div className="relative">
          <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-24 bg-gradient-to-r from-paper to-transparent" />
          <div className="pointer-events-none absolute inset-y-0 right-0 z-10 w-24 bg-gradient-to-l from-paper to-transparent" />
          <div className="flex animate-marquee gap-14 whitespace-nowrap">
            {[...INDUSTRIES, ...INDUSTRIES].map((name, i) => (
              <div
                key={`${name}-${i}`}
                className="flex shrink-0 items-center gap-2 text-[17px] font-semibold tracking-tight text-ink-400"
              >
                <span
                  aria-hidden
                  className="inline-block h-1.5 w-1.5 rounded-full bg-red-300"
                />
                {name}
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

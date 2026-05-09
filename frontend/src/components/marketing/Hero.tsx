import Image from "next/image";
import Link from "next/link";
import { HeroFade } from "./Reveal";

type NowPlaying = {
  initials: string;
  name: string;
  org: string;
  status: string;
  pill: string;
};

const NOW_PLAYING_DEFAULT: NowPlaying = {
  initials: "SF",
  name: "Sienna Fox",
  org: "Brookline Dental",
  status: "Qualifying · 02:14",
  pill: "BOOKED →",
};

export function Hero({
  liveCount = 14238,
  nowPlaying = NOW_PLAYING_DEFAULT,
}: {
  liveCount?: number;
  nowPlaying?: NowPlaying;
} = {}) {
  return (
    <section className="relative overflow-hidden bg-paper text-ink-900">
      {/* Soft red radial glow under the icon (lg+ only). */}
      <div
        aria-hidden
        className="pointer-events-none absolute left-[8%] top-[20%] hidden h-[460px] w-[460px] lg:block"
        style={{
          background:
            "radial-gradient(circle, rgba(232,12,64,0.12), transparent 65%)",
        }}
      />

      <div
        className="relative mx-auto w-full max-w-[1280px] gutter-x"
        style={{
          paddingTop: "clamp(96px, 13vw, 192px)",
          paddingBottom: "clamp(48px, 6vw, 64px)",
        }}
      >
        <div className="flex flex-col-reverse gap-14 lg:grid lg:grid-cols-[1.1fr_1fr] lg:items-center lg:gap-16">
          {/* —— LEFT —— */}
          <div>
            <HeroFade delay={0.05}>
              <LivePill count={liveCount} />
            </HeroFade>

            <HeroFade delay={0.15} y={20}>
              <h1
                className="mt-7 font-sans font-bold text-ink-900"
                style={{
                  fontSize: "clamp(48px, 9vw, 96px)",
                  lineHeight: 0.95,
                  letterSpacing: "-0.045em",
                }}
              >
                The voice of
                <br />
                <em
                  className="relative inline-block text-red-500"
                  style={{ fontStyle: "normal" }}
                >
                  connection.
                  <span
                    aria-hidden
                    className="ml-1.5 inline-block h-[0.78em] w-[6px] animate-callora-caret rounded-[1px] bg-red-500 align-[-0.06em]"
                  />
                </em>
              </h1>
            </HeroFade>

            <HeroFade delay={0.3}>
              <p
                className="mt-8 text-ink-600"
                style={{
                  fontSize: "clamp(16px, 1.6vw, 19px)",
                  lineHeight: 1.55,
                  maxWidth: "46ch",
                }}
              >
                Callora finds your ideal prospects, qualifies them with AI, and
                books meetings on your behalf — so your team only speaks to leads
                who are already interested.
              </p>
            </HeroFade>

            <HeroFade delay={0.45}>
              <CTAPair />
            </HeroFade>
          </div>

          {/* —— RIGHT —— (icon tile + waveform + now-playing); hidden on mobile/tablet */}
          <HeroFade delay={0.35} y={28} className="hidden lg:block">
            <div className="relative mx-auto grid w-full max-w-[560px] place-items-center">
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-[8%] inset-y-[14%] -z-10"
                style={{
                  filter: "blur(20px)",
                  background:
                    "radial-gradient(circle, rgba(232,12,64,0.18), transparent 70%)",
                }}
              />
              <Image
                src="/callora-app-tile-512.png"
                alt=""
                width={200}
                height={200}
                priority
                className="relative h-[140px] w-[140px] rounded-[36px] md:h-[170px] md:w-[170px] lg:h-[200px] lg:w-[200px] lg:rounded-[44px]"
                style={{
                  boxShadow:
                    "0 30px 60px -20px rgba(232,12,64,.45), 0 8px 24px rgba(11,13,16,.10)",
                }}
              />

              <div className="relative mt-9 flex w-full flex-col items-center">
                <Waveform />
                <NowPlayingCard data={nowPlaying} />
              </div>
            </div>
          </HeroFade>
        </div>
      </div>

      <div className="relative h-px w-full bg-ink-200" />
    </section>
  );
}

/* ──────────────── Helpers ──────────────── */

function LivePill({ count }: { count: number }) {
  return (
    <span
      aria-live="polite"
      className="inline-flex items-center gap-3 rounded-full border border-red-50 bg-white pl-2.5 pr-3 py-1.5"
      style={{ boxShadow: "0 1px 0 rgba(11,13,16,.04)" }}
    >
      <LiveDot />
      <span
        className="font-mono uppercase text-red-500 tabular-nums max-[379px]:hidden"
        style={{ fontSize: "12px", letterSpacing: "0.14em" }}
      >
        {count.toLocaleString()} calls placed today
      </span>
    </span>
  );
}

function LiveDot() {
  return (
    <span className="relative inline-flex h-2 w-2">
      <span
        aria-hidden
        className="absolute inset-0 animate-callora-pulse rounded-full"
        style={{ background: "#34d399" }}
      />
      <span
        className="relative h-2 w-2 rounded-full"
        style={{ background: "#10b981" }}
      />
    </span>
  );
}

function CTAPair() {
  return (
    <div className="mt-9 flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:gap-3.5">
      <Link
        href="/register"
        className="group inline-flex items-center justify-center gap-2.5 rounded-full bg-red-500 px-6 py-3.5 text-[15px] font-semibold text-white transition-colors hover:bg-red-600"
        style={{ boxShadow: "0 10px 24px -8px rgba(232,12,64,.45)" }}
      >
        Start free trial
        <span aria-hidden className="text-base transition-transform group-hover:translate-x-0.5">
          →
        </span>
      </Link>
      <a
        href="#demo"
        className="inline-flex items-center justify-center gap-2.5 px-4 py-3.5 text-[15px] font-semibold text-ink-900 sm:justify-start"
      >
        <span
          aria-hidden
          className="grid h-7 w-7 place-items-center rounded-full bg-ink-100"
        >
          <svg width="11" height="11" viewBox="0 0 12 12">
            <path d="M2 1.5v9l8-4.5z" fill="currentColor" />
          </svg>
        </span>
        Watch the demo
      </a>
    </div>
  );
}

function Waveform({
  width = 520,
  height = 140,
  bars = 56,
  seed = 3,
}: {
  width?: number;
  height?: number;
  bars?: number;
  seed?: number;
}) {
  const arr = Array.from({ length: bars }, (_, i) => {
    const t = i / bars;
    const env = Math.pow(Math.sin(t * Math.PI), 1.4);
    const noise = (Math.sin(i * 12.9898 * seed) + 1) / 2;
    return env * (0.35 + noise * 0.65);
  });
  const bw = width / bars;

  return (
    <svg
      aria-hidden
      width="100%"
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid meet"
      className="w-full max-w-[520px] overflow-visible"
    >
      {arr.map((v, i) => {
        const h = Math.max(2, v * height * 0.92);
        const x = i * bw + bw * 0.18;
        const y = (height - h) / 2;
        const w = bw * 0.42;
        const isAccent = i % 3 === 0 || i % 5 === 0;
        const delay = ((i * 53) % 1300) / 1000;
        const dur = 1.2 + ((i * 17) % 9) / 10;
        return (
          <rect
            key={i}
            x={x}
            y={y}
            width={w}
            height={h}
            rx={w / 2}
            fill={isAccent ? "#E80C40" : "rgba(11,13,16,0.08)"}
            className="animate-callora-bar [transform-box:fill-box] [transform-origin:center]"
            style={{
              animationDelay: `-${delay}s`,
              animationDuration: `${dur}s`,
            }}
          />
        );
      })}
    </svg>
  );
}

function NowPlayingCard({ data }: { data: NowPlaying }) {
  return (
    <div
      className="mt-5 flex w-full max-w-[460px] items-center gap-3.5 rounded-[14px] border border-ink-200 bg-white px-4 py-3.5"
      style={{ boxShadow: "0 10px 28px -16px rgba(11,13,16,.18)" }}
    >
      <div
        aria-hidden
        className="grid h-10 w-10 place-items-center rounded-full bg-red-50 font-bold text-red-600"
        style={{ fontSize: "13px" }}
      >
        {data.initials}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-[14px] font-semibold text-ink-900">
            {data.name}
          </span>
          <span className="font-mono text-[10px] text-ink-500 truncate">
            · {data.org}
          </span>
        </div>
        <div className="mt-1 flex items-center gap-2">
          <LiveDot />
          <span
            className="font-mono text-[11px] text-ink-600"
            style={{ letterSpacing: "0.04em" }}
          >
            {data.status}
          </span>
        </div>
      </div>
      <div
        className="rounded-md bg-red-50 px-2 py-1 font-mono text-[10px] font-semibold text-red-600"
        style={{ letterSpacing: "0.1em" }}
      >
        {data.pill}
      </div>
    </div>
  );
}

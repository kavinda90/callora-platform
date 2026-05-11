import Link from "next/link";
import Image from "next/image";

export const metadata = {
  title: "Page not found — Callora",
};

export default function NotFound() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-paper px-6 py-24 text-center text-ink-900">
      <Image
        src="/callora-icon.png"
        alt=""
        width={88}
        height={88}
        priority
        className="h-[88px] w-[88px]"
        style={{ filter: "drop-shadow(0 24px 60px rgba(232,12,64,0.35))" }}
      />
      <p
        className="mt-8 font-mono uppercase text-red-500"
        style={{ fontSize: "11px", letterSpacing: "0.14em" }}
      >
        404 · Not found
      </p>
      <h1
        className="mt-3 font-sans font-bold text-ink-900"
        style={{
          fontSize: "clamp(40px, 6vw, 64px)",
          lineHeight: 1.05,
          letterSpacing: "-0.035em",
        }}
      >
        We couldn&rsquo;t find that page.
      </h1>
      <p
        className="mt-4 max-w-md text-ink-600"
        style={{ fontSize: "16px", lineHeight: 1.55 }}
      >
        The link may be broken, or the page may have moved. Head back to the
        homepage and try again.
      </p>
      <Link
        href="/"
        className="mt-8 inline-flex items-center gap-2 rounded-full bg-red-500 px-6 py-3 text-[14px] font-semibold text-white transition-colors hover:bg-red-600"
        style={{ boxShadow: "0 10px 24px -8px rgba(232,12,64,.45)" }}
      >
        Back to Callora <span aria-hidden>→</span>
      </Link>
    </div>
  );
}

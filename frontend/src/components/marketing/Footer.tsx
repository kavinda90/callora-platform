import Link from "next/link";
import Image from "next/image";

const COLUMNS = [
  {
    title: "Product",
    links: [
      { label: "How it works", href: "/#how-it-works" },
      { label: "Features", href: "/#features" },
      { label: "Pricing", href: "/#pricing" },
      { label: "Integrations", href: "/integrations" },
      { label: "Status", href: "/status" },
    ],
  },
  {
    title: "Company",
    links: [
      { label: "About Redot Global", href: "https://redot.global" },
      { label: "Careers", href: "/careers" },
      { label: "Contact", href: "/contact" },
      { label: "Blog", href: "/blog" },
    ],
  },
  {
    title: "Legal",
    links: [
      { label: "Terms", href: "/terms" },
      { label: "Privacy", href: "/privacy" },
      { label: "DPA", href: "/dpa" },
      { label: "Acceptable use", href: "/acceptable-use" },
    ],
  },
];

export function Footer() {
  return (
    <footer
      className="bg-ink-950 text-ink-300"
      style={{
        paddingTop: "80px",
        paddingBottom: "56px",
        paddingLeft: "var(--gutter)",
        paddingRight: "var(--gutter)",
      }}
    >
      <div className="mx-auto flex max-w-page flex-wrap items-start justify-between gap-12">
        <div className="max-w-sm">
          <Link href="/" aria-label="Callora" className="inline-flex">
            <Image
              src="/callora-horizontal-on-dark.png"
              alt="Callora"
              width={140}
              height={28}
              className="h-7 w-auto"
            />
          </Link>
          <p className="mt-5 text-[13.5px] leading-relaxed text-ink-400">
            The unified call &amp; communications platform for modern teams.
            Find prospects, qualify with AI, book meetings — on autopilot.
          </p>
        </div>

        <div className="grid w-full max-w-[640px] grid-cols-2 gap-8 md:grid-cols-3">
          {COLUMNS.map((col) => (
            <div key={col.title}>
              <h4
                className="mb-3 font-mono uppercase text-white"
                style={{ fontSize: "11px", letterSpacing: "0.14em", fontWeight: 500 }}
              >
                {col.title}
              </h4>
              <ul className="flex flex-col gap-2">
                {col.links.map((link) => (
                  <li key={link.href}>
                    <Link
                      href={link.href}
                      className="text-[13px] text-ink-300 transition-colors hover:text-white"
                    >
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>

      <div
        className="mx-auto mt-12 flex max-w-page flex-wrap items-center justify-between gap-4 border-t border-ink-800 pt-6 font-mono text-ink-500"
        style={{ fontSize: "11px" }}
      >
        <span>
          © {new Date().getFullYear()} Redot Global · Callora is a Redot Global product.
        </span>
        <span className="inline-flex items-center gap-2">
          <span
            aria-hidden
            className="inline-block h-1.5 w-1.5 animate-pulse-dot rounded-full bg-success"
          />
          All systems operational
        </span>
      </div>
    </footer>
  );
}

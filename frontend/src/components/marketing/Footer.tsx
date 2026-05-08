"use client";

import Link from "next/link";
import Image from "next/image";

const COLUMNS = [
  {
    title: "Product",
    links: [
      { label: "How it works", href: "#how-it-works" },
      { label: "Features", href: "#features" },
      { label: "Pricing", href: "#pricing" },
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
    <footer className="bg-ink text-mist">
      <div className="max-w-7xl mx-auto px-6 pt-16 pb-10">
        <div className="grid grid-cols-2 md:grid-cols-5 gap-10">
          <div className="col-span-2">
            <Link href="/" className="inline-block mb-5">
              <Image
                src="/callora-logo-dark.png"
                alt="Callora"
                width={140}
                height={32}
                className="h-8 w-auto"
              />
            </Link>
            <p className="text-sm text-fog max-w-sm leading-relaxed">
              The AI sales rep that doesn&apos;t sleep. Find prospects, qualify
              with AI, book meetings — on autopilot.
            </p>
            <p className="mt-6 text-xs text-fog">
              By{" "}
              <a href="https://redot.global" className="hover:text-white transition-colors">
                Redot Global
              </a>
            </p>
          </div>

          {COLUMNS.map((col) => (
            <div key={col.title}>
              <h4 className="text-xs font-bold uppercase tracking-[0.15em] text-white mb-4">
                {col.title}
              </h4>
              <ul className="space-y-3">
                {col.links.map((link) => (
                  <li key={link.href}>
                    <Link
                      href={link.href}
                      className="text-sm text-fog hover:text-white transition-colors"
                    >
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="mt-14 pt-8 border-t border-slate flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <p className="text-xs text-fog">
            © {new Date().getFullYear()} Redot Global. Callora is a Redot
            Global product.
          </p>
          <div className="flex items-center gap-2 text-xs text-fog">
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full rounded-full bg-success opacity-75 animate-ping" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-success" />
            </span>
            All systems operational
          </div>
        </div>
      </div>
    </footer>
  );
}

"use client";

import Link from "next/link";
import Image from "next/image";
import { useEffect, useState } from "react";
import { Menu, X } from "lucide-react";
import { BtnLink } from "./primitives";

const LINKS = [
  { label: "How it works", href: "/#how-it-works" },
  { label: "Features", href: "/#features" },
  { label: "Pricing", href: "/#pricing" },
  { label: "FAQ", href: "/#faq" },
];

export function Navbar() {
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <header
      className={
        "fixed inset-x-0 top-0 z-50 transition-colors " +
        (scrolled
          ? "topbar-blur border-b border-ink-200"
          : "border-b border-transparent")
      }
    >
      <div
        className="mx-auto flex max-w-page items-center justify-between gutter-x"
        style={{ paddingTop: "14px", paddingBottom: "14px" }}
      >
        <Link href="/" className="flex items-center" aria-label="Callora">
          <Image
            src="/callora-horizontal.png"
            alt="Callora"
            width={140}
            height={22}
            priority
            className="h-[22px] w-auto"
          />
        </Link>

        <nav className="hidden items-center gap-7 md:flex">
          {LINKS.map((link) => (
            <a
              key={link.href}
              href={link.href}
              className="text-[13.5px] font-medium text-ink-700 transition-colors hover:text-ink-950"
            >
              {link.label}
            </a>
          ))}
        </nav>

        <div className="hidden items-center gap-2 md:flex">
          <Link
            href="/login"
            className="px-3 py-2 text-[13px] font-medium text-ink-700 transition-colors hover:text-ink-950"
          >
            Sign in
          </Link>
          <BtnLink href="/register" variant="red" shape="square" size="md">
            Get started
          </BtnLink>
        </div>

        <button
          aria-label="Toggle menu"
          onClick={() => setOpen((v) => !v)}
          className="rounded-md p-2 text-ink-900 md:hidden"
        >
          {open ? <X size={20} /> : <Menu size={20} />}
        </button>
      </div>

      {open && (
        <div className="border-t border-ink-200 bg-paper md:hidden">
          <div className="mx-auto max-w-page gutter-x py-3">
            {LINKS.map((link) => (
              <a
                key={link.href}
                href={link.href}
                onClick={() => setOpen(false)}
                className="block rounded-md px-3 py-3 text-[14px] font-medium text-ink-800 hover:bg-ink-50"
              >
                {link.label}
              </a>
            ))}
            <div className="mt-2 flex flex-col gap-2 border-t border-ink-200 pt-3">
              <Link
                href="/login"
                className="rounded-md px-3 py-3 text-[14px] font-medium text-ink-800 hover:bg-ink-50"
              >
                Sign in
              </Link>
              <BtnLink href="/register" variant="red" shape="square" className="justify-center">
                Get started
              </BtnLink>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}

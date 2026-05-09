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
    const onScroll = () => setScrolled(window.scrollY > 16);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <header
      className={
        "fixed inset-x-0 z-50 transition-all duration-300 ease-out " +
        (scrolled
          ? "top-3 px-3 sm:top-4 sm:px-5"
          : "top-0 px-0 border-b border-ink-100 bg-white/95 backdrop-blur-md")
      }
    >
      <div
        className={
          "mx-auto flex items-center justify-between transition-all duration-300 ease-out " +
          (scrolled
            ? "max-w-[1080px] rounded-2xl border border-ink-200 bg-white/95 px-4 py-2.5 shadow-card backdrop-blur-xl sm:px-5 sm:py-3"
            : "max-w-page rounded-none border border-transparent gutter-x py-3.5")
        }
      >
        <Link href="/" className="flex items-center" aria-label="Callora">
          <Image
            src="/callora-horizontal.png"
            alt="Callora"
            width={210}
            height={34}
            priority
            className={
              "w-auto transition-all duration-300 ease-out " +
              (scrolled ? "h-[22px]" : "h-[26px] sm:h-[30px] md:h-[34px]")
            }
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
        <div
          className={
            "mx-auto mt-2 max-w-page rounded-2xl border border-ink-200 bg-white/95 p-3 shadow-card backdrop-blur-xl md:hidden " +
            (scrolled ? "" : "mx-3 sm:mx-5")
          }
        >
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
              onClick={() => setOpen(false)}
              className="rounded-md px-3 py-3 text-[14px] font-medium text-ink-800 hover:bg-ink-50"
            >
              Sign in
            </Link>
            <BtnLink
              href="/register"
              variant="red"
              shape="square"
              className="justify-center"
            >
              Get started
            </BtnLink>
          </div>
        </div>
      )}
    </header>
  );
}

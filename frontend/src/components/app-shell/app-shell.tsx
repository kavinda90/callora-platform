"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";

import { cn } from "@/lib/utils";
import {
  Sheet,
  SheetContent,
  SheetTitle,
} from "@/components/ui/sheet";

import { AppSidebar } from "./app-sidebar";
import { AppTopbar } from "./app-topbar";
import { NAV_SECTIONS, type NavItem } from "./nav-config";

/**
 * Top-level dashboard shell.
 *
 * Drop-in replacement for the old `HorizonShell` — same props signature so the
 * (dashboard) layout can swap one import line. Responsibilities:
 *   - Renders the desktop sidebar (collapsible) and a mobile Sheet drawer
 *   - Renders the sticky topbar with breadcrumb + search + theme toggle + user menu
 *   - Reserves horizontal space for the sidebar via a fluid `md:pl-*` on the wrapper
 *   - Lays out the main content + a slim footer
 *
 * Auth, billing banners, onboarding gating remain in `(dashboard)/layout.tsx`.
 * This file is presentation only.
 */
export default function AppShell({
  children,
  userName,
  userEmail,
}: {
  children: React.ReactNode;
  userName: string;
  userEmail: string;
}) {
  // Sidebar collapsed state, persisted across reloads.
  const [collapsed, setCollapsed] = useState<boolean>(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const pathname = usePathname() || "";

  useEffect(() => {
    try {
      const v = localStorage.getItem("callora-sidebar-collapsed");
      if (v === "1") setCollapsed(true);
    } catch {
      /* ignore */
    }
  }, []);

  const toggle = () => {
    setCollapsed((c) => {
      const next = !c;
      try {
        localStorage.setItem("callora-sidebar-collapsed", next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  // Close the mobile drawer on route change so links navigate cleanly.
  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Desktop sidebar */}
      <AppSidebar
        collapsed={collapsed}
        onToggle={toggle}
        userName={userName}
        userEmail={userEmail}
      />

      {/* Mobile drawer (Sheet) */}
      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="w-[280px] p-0">
          <SheetTitle className="sr-only">Navigation</SheetTitle>
          <MobileNav userName={userName} userEmail={userEmail} />
        </SheetContent>
      </Sheet>

      {/* Main column — pushed right by sidebar width on md+ */}
      <div
        className={cn(
          "flex min-h-screen flex-col transition-[padding] duration-200 ease-out",
          collapsed ? "md:pl-[72px]" : "md:pl-[260px]"
        )}
      >
        <AppTopbar
          userName={userName}
          userEmail={userEmail}
          onOpenMobileNav={() => setMobileOpen(true)}
        />
        <main className="flex-1">
          <div className="mx-auto w-full max-w-[1400px] px-4 py-6 md:px-6 md:py-8">
            {children}
          </div>
        </main>
        <footer className="border-t border-ink-200 dark:border-white/10">
          <div className="mx-auto flex max-w-[1400px] flex-col items-start justify-between gap-2 px-4 py-4 text-[12px] text-muted-foreground md:flex-row md:items-center md:px-6">
            <span>
              © {new Date().getFullYear()} Callora by{" "}
              <a
                href="https://redot.global"
                className="font-medium text-foreground hover:underline"
              >
                Redot Global
              </a>
            </span>
            <div className="flex items-center gap-4">
              <Link href="/terms" className="hover:text-foreground">
                Terms
              </Link>
              <Link href="/privacy" className="hover:text-foreground">
                Privacy
              </Link>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}

/**
 * Mobile drawer body — same nav as the desktop sidebar but always expanded.
 * Kept inline here (rather than reusing `AppSidebar`) so the desktop layout
 * stays simple and we don't fight the Sheet's fixed positioning.
 */
function MobileNav({
  userName,
  userEmail,
}: {
  userName: string;
  userEmail: string;
}) {
  const pathname = usePathname() || "";
  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      <div className="flex h-16 items-center gap-3 border-b border-sidebar-border px-4">
        <Image
          src="/callora-app-tile-256.png"
          alt="Callora"
          width={36}
          height={36}
          priority
          className="h-9 w-9 rounded-lg"
        />
        <span className="font-sans text-[17px] font-bold tracking-tight">
          Callora
        </span>
      </div>
      <nav className="flex-1 overflow-y-auto px-2 py-4">
        {NAV_SECTIONS.map((section) => (
          <div key={section.label} className="mb-4">
            <div className="mb-1 px-3 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
              {section.label}
            </div>
            <ul className="space-y-0.5">
              {section.items.map((item: NavItem) => {
                const active =
                  pathname === item.path ||
                  pathname.startsWith(item.path + "/");
                const Icon = item.icon;
                return (
                  <li key={item.path}>
                    <Link
                      href={item.path}
                      className={cn(
                        "flex items-center gap-3 rounded-md px-3 py-2 text-[14px] font-medium",
                        active
                          ? "bg-primary/10 text-primary"
                          : "text-foreground/80 hover:bg-sidebar-accent hover:text-foreground"
                      )}
                    >
                      <Icon
                        className={cn(
                          "h-[18px] w-[18px]",
                          active ? "text-primary" : "text-muted-foreground"
                        )}
                      />
                      {item.name}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>
      <div className="border-t border-sidebar-border px-4 py-3">
        <div className="text-[13px] font-semibold text-foreground">
          {userName}
        </div>
        <div className="text-[11.5px] text-muted-foreground">{userEmail}</div>
      </div>
    </div>
  );
}

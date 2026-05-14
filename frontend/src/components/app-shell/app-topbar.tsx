"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { signOut } from "next-auth/react";
import { Bell, Menu, Moon, Search, Sun, User as UserIcon, LogOut, Settings as SettingsIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import { getActiveTitle } from "./nav-config";

/**
 * Top app bar. Sticky, paper-tinted blur (`.topbar-blur` from globals.css),
 * matches the floating-pill aesthetic of the marketing nav.
 *
 * Left:  page title derived from pathname (`getActiveTitle`).
 * Center: search input (visual only — wire to a router later).
 * Right: theme toggle, notifications bell, user avatar dropdown.
 *
 * `onOpenMobileNav` opens the Sheet drawer on small screens.
 */
export function AppTopbar({
  userName,
  userEmail,
  onOpenMobileNav,
}: {
  userName: string;
  userEmail: string;
  onOpenMobileNav: () => void;
}) {
  const pathname = usePathname() || "";
  const title = getActiveTitle(pathname);

  const initials = (userName || userEmail || "U")
    .split(" ")
    .map((s) => s[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();

  return (
    <header
      className={cn(
        "sticky top-0 z-30 h-16 border-b border-ink-200 dark:border-white/10",
        "topbar-blur"
      )}
    >
      <div className="flex h-full items-center gap-3 px-4 md:px-6">
        {/* Mobile nav opener */}
        <Button
          variant="ghost"
          size="icon"
          className="md:hidden"
          onClick={onOpenMobileNav}
          aria-label="Open menu"
        >
          <Menu className="h-5 w-5" />
        </Button>

        {/* Page title */}
        <div className="min-w-0 flex-1 md:flex-none">
          <div className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-muted-foreground">
            Callora
          </div>
          <h1 className="truncate text-[15px] font-semibold leading-tight text-foreground">
            {title}
          </h1>
        </div>

        {/* Search */}
        <div className="ml-auto hidden flex-1 max-w-md md:block">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              placeholder="Search leads, campaigns…"
              className="h-9 bg-white pl-9 dark:bg-card"
            />
          </div>
        </div>

        {/* Right cluster */}
        <div className="flex items-center gap-1.5 md:ml-3">
          <ThemeToggle />
          <Button
            variant="ghost"
            size="icon"
            aria-label="Notifications"
            className="relative"
          >
            <Bell className="h-[18px] w-[18px]" />
            <span className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-primary" />
          </Button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                aria-label="Account menu"
                className="flex items-center gap-2 rounded-full p-0.5 outline-none ring-offset-background transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                <Avatar className="h-8 w-8 ring-1 ring-ink-200 dark:ring-white/10">
                  <AvatarFallback>{initials}</AvatarFallback>
                </Avatar>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel>
                <div className="flex flex-col gap-0.5">
                  <span className="truncate text-[13px] font-semibold">
                    {userName}
                  </span>
                  <span className="truncate text-[11.5px] font-normal text-muted-foreground">
                    {userEmail}
                  </span>
                </div>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild>
                <Link href="/settings">
                  <UserIcon className="mr-2 h-4 w-4" /> Profile
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                <Link href="/settings">
                  <SettingsIcon className="mr-2 h-4 w-4" /> Settings
                </Link>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => signOut({ callbackUrl: "/login" })}
                className="text-destructive focus:text-destructive"
              >
                <LogOut className="mr-2 h-4 w-4" /> Sign out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </header>
  );
}

/**
 * Light/dark toggle. Manipulates the `class` on <html> (tailwind darkMode strategy).
 * Persists choice in localStorage. Hydration-safe — first render shows Sun without
 * relying on any storage access.
 */
function ThemeToggle() {
  const [theme, setTheme] = useState<"light" | "dark">("light");

  useEffect(() => {
    const stored = (typeof window !== "undefined" &&
      localStorage.getItem("callora-theme")) as "light" | "dark" | null;
    const initial =
      stored ||
      (window.matchMedia?.("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light");
    setTheme(initial);
    document.documentElement.classList.toggle("dark", initial === "dark");
  }, []);

  const flip = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    document.documentElement.classList.toggle("dark", next === "dark");
    try {
      localStorage.setItem("callora-theme", next);
    } catch {
      /* ignore */
    }
  };

  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label="Toggle theme"
      onClick={flip}
    >
      {theme === "light" ? (
        <Sun className="h-[18px] w-[18px]" />
      ) : (
        <Moon className="h-[18px] w-[18px]" />
      )}
    </Button>
  );
}

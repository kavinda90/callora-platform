"use client";

import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { ChevronsLeft, LogOut } from "lucide-react";
import { signOut } from "next-auth/react";

import { cn } from "@/lib/utils";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

import { NAV_SECTIONS, type NavItem } from "./nav-config";

/**
 * Desktop sidebar. Collapses to an icon-only rail when `collapsed` is true.
 *
 * Modeled visually on shadcn-admin (https://github.com/satnaing/shadcn-admin):
 * brand at top, sectioned nav with group labels, user pill at bottom, hairline
 * border on the right. Theming follows the landing page: paper background
 * (`bg-sidebar`), ink text, brand-red active state.
 */
export function AppSidebar({
  collapsed,
  onToggle,
  userName,
  userEmail,
}: {
  collapsed: boolean;
  onToggle: () => void;
  userName: string;
  userEmail: string;
}) {
  return (
    <TooltipProvider delayDuration={0}>
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-40 hidden flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[width] duration-200 ease-out md:flex",
          collapsed ? "w-[72px]" : "w-[260px]"
        )}
        aria-label="Primary"
      >
        {/* Brand + collapse toggle */}
        <div
          className={cn(
            "flex h-16 items-center border-b border-sidebar-border",
            collapsed ? "justify-center px-2" : "justify-between px-4"
          )}
        >
          <Link
            href="/dashboard"
            className="flex items-center"
            aria-label="Callora dashboard"
          >
            {collapsed ? (
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                <span className="text-[15px] font-bold leading-none">C</span>
              </div>
            ) : (
              <Image
                src="/callora-horizontal.png"
                alt="Callora"
                width={140}
                height={28}
                priority
                className="h-7 w-auto"
              />
            )}
          </Link>
          {!collapsed && (
            <Button
              variant="ghost"
              size="icon"
              onClick={onToggle}
              aria-label="Collapse sidebar"
              className="h-8 w-8"
            >
              <ChevronsLeft className="h-4 w-4" />
            </Button>
          )}
        </div>

        {/* Nav */}
        <nav className="flex-1 overflow-y-auto px-2 py-4">
          {NAV_SECTIONS.map((section) => (
            <NavGroup
              key={section.label}
              label={section.label}
              items={section.items}
              collapsed={collapsed}
            />
          ))}
          {collapsed && (
            <div className="mt-2 flex justify-center px-2">
              <Button
                variant="ghost"
                size="icon"
                onClick={onToggle}
                aria-label="Expand sidebar"
                className="h-8 w-8 rotate-180"
              >
                <ChevronsLeft className="h-4 w-4" />
              </Button>
            </div>
          )}
        </nav>

        {/* User pill */}
        <div className="border-t border-sidebar-border p-3">
          <UserPill
            userName={userName}
            userEmail={userEmail}
            collapsed={collapsed}
          />
        </div>
      </aside>
    </TooltipProvider>
  );
}

function NavGroup({
  label,
  items,
  collapsed,
}: {
  label: string;
  items: NavItem[];
  collapsed: boolean;
}) {
  return (
    <div className="mb-4">
      {!collapsed && (
        <div className="mb-1 px-3 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
          {label}
        </div>
      )}
      <ul className="space-y-0.5">
        {items.map((item) => (
          <NavLink key={item.path} item={item} collapsed={collapsed} />
        ))}
      </ul>
    </div>
  );
}

function NavLink({ item, collapsed }: { item: NavItem; collapsed: boolean }) {
  const pathname = usePathname() || "";
  const active =
    pathname === item.path || pathname.startsWith(item.path + "/");
  const Icon = item.icon;

  const link = (
    <Link
      href={item.path}
      className={cn(
        "group flex items-center gap-3 rounded-md px-3 py-2 text-[13.5px] font-medium transition-colors",
        active
          ? "bg-primary/10 text-primary"
          : "text-foreground/80 hover:bg-sidebar-accent hover:text-foreground",
        collapsed && "justify-center px-2"
      )}
    >
      <Icon
        className={cn(
          "h-[18px] w-[18px] shrink-0",
          active ? "text-primary" : "text-muted-foreground group-hover:text-foreground"
        )}
      />
      {!collapsed && <span className="truncate">{item.name}</span>}
    </Link>
  );

  if (collapsed) {
    return (
      <li>
        <Tooltip>
          <TooltipTrigger asChild>{link}</TooltipTrigger>
          <TooltipContent side="right">{item.name}</TooltipContent>
        </Tooltip>
      </li>
    );
  }
  return <li>{link}</li>;
}

function UserPill({
  userName,
  userEmail,
  collapsed,
}: {
  userName: string;
  userEmail: string;
  collapsed: boolean;
}) {
  const initials = (userName || userEmail || "U")
    .split(" ")
    .map((s) => s[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();

  if (collapsed) {
    return (
      <div className="flex justify-center">
        <Tooltip>
          <TooltipTrigger asChild>
            <Avatar className="h-9 w-9 ring-1 ring-sidebar-border">
              <AvatarFallback>{initials}</AvatarFallback>
            </Avatar>
          </TooltipTrigger>
          <TooltipContent side="right">
            <div className="text-xs">
              <div className="font-semibold">{userName}</div>
              <div className="opacity-70">{userEmail}</div>
            </div>
          </TooltipContent>
        </Tooltip>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-3 rounded-md px-2 py-1.5">
      <Avatar className="h-9 w-9 ring-1 ring-sidebar-border">
        <AvatarFallback>{initials}</AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-semibold text-foreground">
          {userName}
        </div>
        <div className="truncate text-[11.5px] text-muted-foreground">
          {userEmail}
        </div>
      </div>
      <button
        type="button"
        onClick={() => signOut({ callbackUrl: "/login" })}
        className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground"
        aria-label="Sign out"
      >
        <LogOut className="h-4 w-4" />
      </button>
    </div>
  );
}

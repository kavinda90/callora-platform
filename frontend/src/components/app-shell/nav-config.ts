import {
  LayoutDashboard,
  Megaphone,
  Users,
  Contact,
  GitBranch,
  ListChecks,
  CalendarClock,
  Mail,
  Send,
  Layers,
  BarChart3,
  Phone,
  Ban,
  CreditCard,
  Settings,
  Plug,
  Sparkles,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

/**
 * Sidebar nav model for the Callora dashboard shell.
 *
 * Routes are carried verbatim from `src/horizon-ui/routes.tsx` — same labels,
 * same paths, same order. The icon set swaps from react-icons/md to lucide-react
 * (which already powers the marketing landing) so we have one icon family across
 * the whole product.
 *
 * Items are grouped into sections (Overview / Outbound / CRM / Insights / Settings)
 * to give the sidebar visual rhythm. The flat horizon list is preserved — we just
 * partition it.
 */
export type NavItem = {
  name: string;
  path: string;
  icon: LucideIcon;
};

export type NavSection = {
  label: string;
  items: NavItem[];
};

export const NAV_SECTIONS: NavSection[] = [
  {
    label: "Overview",
    items: [
      { name: "Dashboard", path: "/dashboard", icon: LayoutDashboard },
      { name: "Analytics", path: "/analytics", icon: BarChart3 },
    ],
  },
  {
    label: "Outbound",
    items: [
      { name: "Campaigns", path: "/campaigns", icon: Megaphone },
      { name: "Leads", path: "/leads", icon: Users },
      { name: "Cold Email", path: "/cold-email", icon: Send },
      { name: "Outreach", path: "/outreach", icon: Layers },
      { name: "Email Marketing", path: "/email-marketing", icon: Mail },
      { name: "Demo Call", path: "/demo", icon: Phone },
    ],
  },
  {
    label: "CRM",
    items: [
      { name: "Contacts", path: "/contacts", icon: Contact },
      { name: "Pipeline", path: "/pipeline", icon: GitBranch },
      { name: "Tasks", path: "/tasks", icon: ListChecks },
      { name: "Follow-ups", path: "/follow-ups", icon: CalendarClock },
    ],
  },
  {
    label: "Insights",
    items: [
      { name: "Coaching", path: "/coaching", icon: Sparkles },
      { name: "Analytics Pro", path: "/analytics-pro", icon: BarChart3 },
      { name: "Blacklist", path: "/blacklist", icon: Ban },
    ],
  },
  {
    label: "Integrations",
    items: [
      { name: "GoHighLevel", path: "/integrations/ghl", icon: Plug },
      { name: "Call Tools", path: "/call-config", icon: Phone },
    ],
  },
  {
    label: "Account",
    items: [
      { name: "Billing", path: "/billing", icon: CreditCard },
      { name: "Settings", path: "/settings", icon: Settings },
    ],
  },
];

/** Flat list, used by the topbar breadcrumb util. */
export const NAV_FLAT: NavItem[] = NAV_SECTIONS.flatMap((s) => s.items);

/** Find the closest matching nav item for a pathname (longest prefix wins). */
export function getActiveItem(pathname: string): NavItem | undefined {
  let best: NavItem | undefined;
  for (const item of NAV_FLAT) {
    if (pathname === item.path || pathname.startsWith(item.path + "/")) {
      if (!best || item.path.length > best.path.length) best = item;
    }
  }
  return best;
}

export function getActiveTitle(pathname: string): string {
  return getActiveItem(pathname)?.name || "Dashboard";
}

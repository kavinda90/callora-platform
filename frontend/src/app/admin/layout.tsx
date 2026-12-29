import Image from "next/image";
import Link from "next/link";
import { cookies } from "next/headers";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Building2,
  CreditCard,
  DollarSign,
  Gauge,
  Inbox,
  KeyRound,
  LayoutDashboard,
  Mail,
  PhoneCall,
  ShieldOff,
  ScrollText,
  type LucideIcon,
} from "lucide-react";
import { PLATFORM_COOKIE } from "@/lib/platformApi";
import { logoutAction } from "./logoutAction";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { ErrorReports } from "@/components/error-reports";

export const metadata = {
  title: "Callora Admin",
  description: "Callora platform administration — by Redot Global",
};

type NavItem = { name: string; href: string; icon: LucideIcon };
type NavGroup = { label: string; items: NavItem[] };

const NAV: NavGroup[] = [
  {
    label: "Platform",
    items: [
      { name: "Dashboard", href: "/admin", icon: LayoutDashboard },
      { name: "Tenants", href: "/admin/tenants", icon: Building2 },
      { name: "Plans", href: "/admin/plans", icon: CreditCard },
      { name: "Number pool", href: "/admin/numbers", icon: PhoneCall },
    ],
  },
  {
    label: "Operations",
    items: [
      { name: "Spend caps", href: "/admin/spend-caps", icon: DollarSign },
      { name: "Concurrency", href: "/admin/concurrency", icon: Gauge },
      { name: "Anomalies", href: "/admin/anomalies", icon: AlertTriangle },
      { name: "DLQ", href: "/admin/dlq", icon: Inbox },
      { name: "DNC list", href: "/admin/dnc", icon: ShieldOff },
    ],
  },
  {
    label: "Insights",
    items: [
      { name: "Metrics", href: "/admin/metrics", icon: Activity },
      { name: "Unit economics", href: "/admin/unit-economics", icon: BarChart3 },
      { name: "Audit log", href: "/admin/audit", icon: ScrollText },
      { name: "Emails", href: "/admin/emails", icon: Mail },
    ],
  },
  {
    label: "System",
    items: [{ name: "Secrets", href: "/admin/secrets", icon: KeyRound }],
  },
];

export default async function AdminLayout({
  children,
}: {
  children: ReactNode;
}) {
  const c = await cookies();
  const hasToken = !!c.get(PLATFORM_COOKIE)?.value;

  if (!hasToken) {
    return <div className="bg-paper min-h-screen text-ink-900">{children}</div>;
  }

  return (
    <div className="bg-paper min-h-screen text-ink-900 flex">
      <ErrorReports />
      <aside className="fixed inset-y-0 left-0 z-30 w-[240px] bg-white border-r border-ink-200 flex flex-col">
        <div className="flex h-16 items-center gap-3 border-b border-ink-100 px-[18px]">
          <Link href="/admin" className="flex items-center gap-3">
            <Image
              src="/callora-app-tile-256.png"
              alt="Callora"
              width={36}
              height={36}
              priority
              className="h-9 w-9 rounded-lg"
            />
            <span className="font-sans text-[17px] font-bold tracking-tight text-ink-900">
              Callora
            </span>
          </Link>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
          {NAV.map((group) => (
            <div key={group.label}>
              <p className="px-3 pt-[14px] pb-1.5 font-mono text-[10px] uppercase tracking-[0.12em] text-ink-400">
                {group.label}
              </p>
              <ul className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        className="flex items-center gap-2.5 rounded-lg px-3 py-2 text-[13.5px] font-medium text-ink-700 transition-colors hover:bg-ink-50 hover:text-ink-900"
                      >
                        <Icon className="h-4 w-4 shrink-0" />
                        <span>{item.name}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>

        <div className="border-t border-ink-100 px-3 py-4">
          <form action={logoutAction}>
            <Button
              type="submit"
              variant="ghost"
              className="w-full justify-start text-ink-500 hover:text-danger"
            >
              Sign out
            </Button>
          </form>
          <p className="mt-3 px-3 font-mono text-[10px] uppercase tracking-[0.12em] text-ink-400">
            Redot Global
          </p>
        </div>
      </aside>

      <main className="flex-1 ml-[240px] p-8">{children}</main>
    </div>
  );
}

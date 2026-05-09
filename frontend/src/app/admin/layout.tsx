import Image from "next/image";
import Link from "next/link";
import { cookies } from "next/headers";
import { PLATFORM_COOKIE } from "@/lib/platformApi";
import { logoutAction } from "./logoutAction";
import type { ReactNode } from "react";

export const metadata = {
  title: "Callora Admin",
  description: "Callora platform administration — by Redot Global",
};

type NavItem = { name: string; href: string };
type NavGroup = { label: string; items: NavItem[] };

const NAV: NavGroup[] = [
  {
    label: "Platform",
    items: [
      { name: "Dashboard", href: "/admin" },
      { name: "Tenants", href: "/admin/tenants" },
      { name: "Plans", href: "/admin/plans" },
      { name: "Number pool", href: "/admin/numbers" },
    ],
  },
  {
    label: "Operations",
    items: [
      { name: "Spend caps", href: "/admin/spend-caps" },
      { name: "Concurrency", href: "/admin/concurrency" },
      { name: "Anomalies", href: "/admin/anomalies" },
      { name: "DLQ", href: "/admin/dlq" },
      { name: "DNC list", href: "/admin/dnc" },
    ],
  },
  {
    label: "Insights",
    items: [
      { name: "Metrics", href: "/admin/metrics" },
      { name: "Unit economics", href: "/admin/unit-economics" },
      { name: "Audit log", href: "/admin/audit" },
      { name: "Emails", href: "/admin/emails" },
    ],
  },
  {
    label: "System",
    items: [{ name: "Secrets", href: "/admin/secrets" }],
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
      <aside className="fixed inset-y-0 left-0 z-30 w-[240px] bg-white border-r border-ink-200 flex flex-col">
        <div className="px-[18px] py-6 border-b border-ink-100">
          <Link href="/admin" className="block">
            <Image
              src="/callora-horizontal.png"
              alt="Callora"
              width={140}
              height={36}
              priority
            />
          </Link>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
          {NAV.map((group) => (
            <div key={group.label}>
              <p className="px-3 pt-[14px] pb-1.5 font-mono text-[10px] uppercase tracking-[0.12em] text-ink-400">
                {group.label}
              </p>
              <ul className="space-y-0.5">
                {group.items.map((item) => (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      className="block rounded-lg px-3 py-2 text-[13.5px] font-medium text-ink-700 transition-colors hover:bg-ink-50 hover:text-ink-900"
                    >
                      {item.name}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>

        <div className="border-t border-ink-100 px-3 py-4">
          <form action={logoutAction}>
            <button
              type="submit"
              className="w-full rounded-lg px-3 py-2 text-left text-[13.5px] font-medium text-ink-500 transition-colors hover:bg-ink-50 hover:text-danger"
            >
              Sign out
            </button>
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

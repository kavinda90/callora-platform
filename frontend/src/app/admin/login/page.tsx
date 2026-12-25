import Image from "next/image";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { PLATFORM_COOKIE } from "@/lib/platformApi";
import { clientIpHeader } from "@/lib/clientIp";
import { Button } from "@/components/ui/button";

const BASE =
  process.env.PLATFORM_API_URL ||
  process.env.API_URL ||
  "http://localhost:4000/api/platform";

function loginUrl(): string {
  if (BASE.endsWith("/api/platform")) return BASE + "/auth/login";
  if (BASE.endsWith("/api")) return BASE + "/platform/auth/login";
  return BASE.replace(/\/$/, "") + "/api/platform/auth/login";
}

async function loginAction(formData: FormData) {
  "use server";
  const email = String(formData.get("email") || "");
  const password = String(formData.get("password") || "");
  const res = await fetch(loginUrl(), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await clientIpHeader()) },
    body: JSON.stringify({ email, password }),
    cache: "no-store",
  });
  if (!res.ok) {
    redirect(`/admin/login?error=${res.status === 429 ? "limited" : "invalid"}`);
  }
  const data = await res.json();
  const c = await cookies();
  c.set(PLATFORM_COOKIE, data.token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 12,
  });
  redirect("/admin");
}

export const metadata = {
  title: "Sign in · Callora Admin",
  description: "Callora platform administration — by Redot Global",
};

export default async function AdminLoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const sp = await searchParams;
  return (
    <div className="min-h-screen grid lg:grid-cols-2 bg-paper">
      <div className="flex items-center justify-center px-6 py-12">
        <div className="w-full max-w-sm">
          <Image
            src="/callora-horizontal.png"
            alt="Callora"
            width={156}
            height={40}
            priority
            className="mb-10"
          />
          <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-ink-500 mb-2">
            Platform admin
          </p>
          <h1 className="text-h3 font-bold text-ink-900 mb-3">
            Sign in to Callora
          </h1>
          <p className="text-ink-600 mb-8">
            Super-admin access for organizations, plans, and platform health.
          </p>

          <form action={loginAction} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-ink-800 mb-1.5">
                Email
              </label>
              <input
                name="email"
                type="email"
                required
                autoFocus
                placeholder="you@redot.global"
                className="w-full rounded-lg border border-ink-200 bg-white px-3 py-2.5 text-ink-900 placeholder:text-ink-400 focus:border-red-500 focus:outline-none focus:ring-4 focus:ring-red-500/15"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-ink-800 mb-1.5">
                Password
              </label>
              <input
                name="password"
                type="password"
                required
                placeholder="••••••••"
                className="w-full rounded-lg border border-ink-200 bg-white px-3 py-2.5 text-ink-900 placeholder:text-ink-400 focus:border-red-500 focus:outline-none focus:ring-4 focus:ring-red-500/15"
              />
            </div>

            {sp.error && (
              <p className="rounded-lg border border-danger/30 bg-red-50 px-3 py-2 text-sm text-brand-700">
                {sp.error === "limited"
                  ? "Too many attempts. Try again in 15 minutes."
                  : "Invalid credentials. Try again."}
              </p>
            )}

            <Button type="submit" size="lg" className="w-full">
              Sign in
            </Button>
          </form>

          <p className="mt-10 text-xs text-ink-400">
            Callora platform · by Redot Global
          </p>
        </div>
      </div>

      <div className="relative hidden lg:flex items-center justify-center bg-ink-950 overflow-hidden">
        <div
          aria-hidden
          className="absolute -top-24 -right-24 h-[480px] w-[480px] rounded-full opacity-40 blur-3xl"
          style={{
            background:
              "radial-gradient(circle, rgba(232,12,64,0.55) 0%, rgba(232,12,64,0) 70%)",
          }}
        />
        <div className="relative z-10 max-w-md text-center px-8">
          <Image
            src="/callora-horizontal-on-dark.png"
            alt="Callora"
            width={220}
            height={56}
            className="mx-auto mb-8"
            priority
          />
          <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-brand-400 mb-3">
            By Redot Global
          </p>
          <p className="text-xl font-semibold text-white leading-snug">
            AI-powered cold calling, fully automated lead generation, and
            tenant-grade controls.
          </p>
          <p className="mt-4 text-sm text-ink-400">
            Sign in to manage organizations, plans, spend caps, and platform
            health.
          </p>
        </div>
      </div>
    </div>
  );
}

import Image from "next/image";
import { Lock } from "lucide-react";
import { Card } from "@/components/ui/card";
import { SignOutButton } from "@/components/sign-out-button";

/**
 * Stands in for the whole dashboard when the organisation is closed. With no
 * children it says so; an admin with an unfinished deletion gets the data page.
 */
export default function ClosedScreen({ children }: { children?: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="flex items-center justify-between border-b border-ink-200 px-4 py-3 md:px-6">
        <Image
          src="/callora-horizontal.png"
          alt="Callora"
          width={140}
          height={26}
          priority
          className="h-[26px] w-auto"
        />
        <SignOutButton />
      </header>
      <main className="mx-auto w-full max-w-3xl px-4 py-8">
        {children ?? <ClosedNotice />}
      </main>
    </div>
  );
}

export function ClosedNotice({ admin = false }: { admin?: boolean }) {
  return (
    <Card extra="p-6">
      <Lock aria-hidden className="h-6 w-6 text-ink-500" />
      <h1 className="mt-3 text-2xl font-bold text-ink-900">
        This organisation is closed
      </h1>
      <p className="mt-2 text-sm text-ink-700">
        {admin
          ? "Its subscription was cancelled, so the dashboard is not available. You can still download or delete its data below."
          : "Its deletion has been requested, or its subscription was cancelled, so the dashboard is not available."}
      </p>
      <p className="mt-2 text-sm text-ink-700">
        If you did not expect this, {admin ? "" : "ask an admin of your organisation or "}email{" "}
        <a className="font-medium underline" href="mailto:hello@callora.ai">
          hello@callora.ai
        </a>
        .
      </p>
    </Card>
  );
}

import Link from "next/link";
import { getServerSession } from "next-auth";
import { Database } from "lucide-react";
import { authOptions } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/** The way to /settings/data. Export and deletion are for admins only. */
export default async function DataSettingsCard() {
  const session = await getServerSession(authOptions);
  if (session?.user?.role !== "ADMIN") return null;

  return (
    <Card extra="flex flex-wrap items-center justify-between gap-4 px-6 py-5">
      <div>
        <h2 className="text-lg font-bold text-ink-900">Your data</h2>
        <p className="mt-1 text-sm text-ink-700">
          Export your organisation&apos;s data, or delete the organisation.
        </p>
      </div>
      <Button asChild variant="outline">
        <Link href="/settings/data">
          <Database aria-hidden />
          Export or delete
        </Link>
      </Button>
    </Card>
  );
}

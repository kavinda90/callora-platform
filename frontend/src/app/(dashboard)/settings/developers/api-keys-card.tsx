import Link from "next/link";
import { getServerSession } from "next-auth";
import { KeyRound } from "lucide-react";
import { authOptions } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/** The way to the API keys. Only admins can create and revoke them. */
export default async function ApiKeysCard() {
  const session = await getServerSession(authOptions);
  if (session?.user?.role !== "ADMIN") return null;

  return (
    <Card extra="flex flex-wrap items-center justify-between gap-4 px-6 py-5">
      <div>
        <h2 className="text-lg font-bold text-ink-900">API keys</h2>
        <p className="mt-1 text-sm text-ink-700">Let your own tools read your contacts, leads and deals.</p>
      </div>
      <Button asChild variant="outline">
        <Link href="/settings/developers/api-keys">
          <KeyRound aria-hidden />
          Manage keys
        </Link>
      </Button>
    </Card>
  );
}

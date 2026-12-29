import Link from "next/link";
import { Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/** The way to /settings/team. */
export default function TeamCard() {
  return (
    <Card extra="flex flex-wrap items-center justify-between gap-4 px-6 py-5">
      <div>
        <h2 className="text-lg font-bold text-ink-900">Team</h2>
        <p className="mt-1 text-sm text-ink-700">See who has access to your organisation.</p>
      </div>
      <Button asChild variant="outline">
        <Link href="/settings/team">
          <Users aria-hidden />
          View team
        </Link>
      </Button>
    </Card>
  );
}

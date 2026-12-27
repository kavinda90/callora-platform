import { unstable_rethrow } from "next/navigation";
import Link from "next/link";
import { listAutomations } from "@/app/actions/email-marketing";
import { AutomationsList } from "./list";

export const dynamic = "force-dynamic";

export default async function AutomationsPage() {
 let items: any[] = [];
 let available = false;
 let failed = false;
 try {
 const res = await listAutomations();
 items = res.items ?? [];
 available = res.available === true;
 } catch (err) {
  unstable_rethrow(err);
 console.error("Automations:", err);
 failed = true;
 }

 return (
 <div className="space-y-6">
 <div className="flex items-center justify-between">
 <div>
 <h1 className="text-2xl font-semibold text-ink-900 ">Automations</h1>
 <p className="mt-1 text-sm text-ink-500 ">
 A series of emails that starts when something happens, such as a won deal.
 </p>
 </div>
 <Link
 href="/email-marketing/automations/new"
 className="inline-flex items-center gap-1.5 rounded-lg bg-red-500 px-4 py-2 text-sm font-medium text-white hover:bg-red-600"
 >
 New Automation
 </Link>
 </div>

 {failed ? (
 <p className="rounded-xl border border-ink-200 bg-white px-4 py-3 text-sm text-ink-700">
 We couldn&apos;t load your automations. Reload the page to try again.
 </p>
 ) : (
 <AutomationsList initial={items} available={available} />
 )}
 </div>
 );
}

import { unstable_rethrow } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { fetchWithAuth } from "@/lib/api";
import { BlacklistManager } from "@/components/blacklist-manager";

export default async function BlacklistPage() {
 const session = await getServerSession(authOptions);
 let entries: any[] = [];
 try {
 entries = await fetchWithAuth("/blacklist");
 } catch (err) {
  unstable_rethrow(err);
 entries = [];
 }

 return (
 <div className="space-y-6">
 <div>
 <h1 className="text-2xl font-semibold text-ink-900 ">Blacklist</h1>
 <p className="mt-1 text-sm text-ink-500 ">
 Numbers on this list will never be dialled by any campaign.
 </p>
 </div>
 <BlacklistManager initial={entries} canRemove={session?.user?.role === "ADMIN"} />
 </div>
 );
}

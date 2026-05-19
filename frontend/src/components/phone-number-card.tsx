import { Card } from "@/components/ui/card";
import { getAssignedNumber } from "@/app/actions/phone-number";

/**
 * Settings → Phone Number card. Read-only. Shows the org's dedicated
 * outbound number when assigned, or a "Shared trial number" label if
 * provisioning is still pending (e.g. trial orgs using the pool).
 */
export default async function PhoneNumberCard() {
 const number = await getAssignedNumber();

 const isDedicated = !!number?.isDedicated && !!number?.e164;
 const display = isDedicated ? number!.e164 : "Shared trial number";
 const sub = isDedicated
 ? `Status: ${number!.status}`
 : "Trial accounts share a Callora-managed pool number. Upgrade to a paid plan to receive your own dedicated number.";

 return (
 <Card extra="p-0">
 <div className="border-b border-ink-200 px-6 py-5 ">
 <h2 className="text-lg font-bold text-ink-900 ">
 Phone Number
 </h2>
 <p className="mt-1 text-sm text-ink-700 ">
 The outbound number Callora uses for your AI calls.
 </p>
 </div>
 <div className="px-6 py-5">
 <div className="rounded-xl border border-ink-200 bg-lightPrimary px-4 py-3 ">
 <div className="text-xs font-semibold uppercase tracking-wide text-ink-500 ">
 Assigned number
 </div>
 <div className="mt-1 text-base font-semibold text-ink-900 ">
 {display}
 </div>
 <p className="mt-2 text-xs text-ink-500 ">{sub}</p>
 </div>
 </div>
 </Card>
 );
}

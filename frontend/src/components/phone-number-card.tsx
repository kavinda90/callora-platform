import { Card } from "@/components/ui/card";
import { getAssignedNumber } from "@/app/actions/phone-number";

/**
 * Settings → Phone Number card. Read-only. Shows the org's own outbound
 * number, or that calls use a shared one while it has none.
 */
export default async function PhoneNumberCard() {
 const number = await getAssignedNumber();

 const display = !number ? "Unavailable" : number.e164 ?? "Shared number";
 const sub = !number
 ? "Your number can't be shown right now. Refresh in a moment."
 : number.e164
 ? "This number is yours alone."
 : "You don't have your own number yet. Your calls use a number that Callora customers share.";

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

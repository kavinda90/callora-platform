import { unstable_rethrow } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getAiCallerSettings } from "@/app/actions/ai-caller";
import { AiCallerForm } from "@/components/ai-caller-form";
import { Card } from "@/components/ui/card";
import PhoneNumberCard from "@/components/phone-number-card";
import SpendCapCard from "@/components/spend-cap-card";
import DataSettingsCard from "./data/data-settings-card";
import ApiKeysCard from "./developers/api-keys-card";
import TeamCard from "./team/team-card";

export default async function SettingsPage() {
 const session = await getServerSession(authOptions);
 const aiCaller = await getAiCallerSettings().catch((err) => {
   unstable_rethrow(err);
   return {
     aiCallerName: "Alex",
     aiCallerCompany: "",
     aiCallerPhone: "",
     aiSystemPrompt: null,
   };
 });

 return (
 <div>
 <div className="mt-3">
 <h1 className="text-2xl font-bold text-ink-900 ">
 Settings
 </h1>
 <p className="mt-1 text-sm text-ink-700">
 Manage your AI caller, phone number, and spend caps.
 </p>
 </div>

 <div className="mt-5 max-w-3xl space-y-5">
 <PhoneNumberCard />

 <SpendCapCard />

 <Card extra="p-0">
 <div className="border-b border-ink-200 px-6 py-5 ">
 <h2 className="text-lg font-bold text-ink-900 ">
 AI Caller Persona
 </h2>
 <p className="mt-1 text-sm text-ink-700">
 Configure how your AI caller introduces itself on outbound calls.
 </p>
 </div>
 <div className="space-y-5 px-6 py-5">
 <AiCallerForm initial={aiCaller} canEdit={session?.user?.role === "ADMIN"} />
 </div>
 </Card>

 <TeamCard />
 <ApiKeysCard />
 <DataSettingsCard />
 </div>
 </div>
 );
}

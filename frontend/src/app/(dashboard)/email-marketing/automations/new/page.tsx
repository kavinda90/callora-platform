import { unstable_rethrow } from "next/navigation";
import { listAutomations, listTemplates } from "@/app/actions/email-marketing";
import { AutomationBuilder } from "./builder";

export const dynamic = "force-dynamic";

async function readTemplates(): Promise<any[]> {
  try {
    const res = await listTemplates();
    return res.items ?? [];
  } catch (err) {
    unstable_rethrow(err);
    console.error(err);
    return [];
  }
}

async function readAvailable(): Promise<boolean> {
  try {
    const res = await listAutomations();
    return res.available === true;
  } catch (err) {
    unstable_rethrow(err);
    console.error(err);
    return false;
  }
}

export default async function NewAutomationPage() {
  const [templates, available] = await Promise.all([readTemplates(), readAvailable()]);

  return <AutomationBuilder templates={templates} available={available} />;
}

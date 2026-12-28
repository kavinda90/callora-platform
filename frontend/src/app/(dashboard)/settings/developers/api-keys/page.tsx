import { unstable_rethrow } from "next/navigation";
import { listPublicApiKeys } from "@/app/actions/api-keys";
import ApiKeysClient from "./api-keys-client";

export const dynamic = "force-dynamic";

export default async function ApiKeysPage() {
  let keys: Awaited<ReturnType<typeof listPublicApiKeys>> = [];
  let error: string | null = null;
  try {
    keys = await listPublicApiKeys();
  } catch (err) {
    unstable_rethrow(err);
    error = "We couldn't load your API keys. Please try again later.";
  }
  return <ApiKeysClient initial={keys} error={error} />;
}

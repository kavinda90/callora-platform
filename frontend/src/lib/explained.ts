import { ApiError, type fetchWithAuth } from "@/lib/api";

/**
 * Next.js hides the message of a thrown error from the browser in production,
 * so a refusal that the API explains is returned as `{ explanation }`.
 */
export async function explained(request: ReturnType<typeof fetchWithAuth>) {
  try {
    return await request;
  } catch (err) {
    if (err instanceof ApiError && err.explanation) return { explanation: err.explanation };
    throw err;
  }
}

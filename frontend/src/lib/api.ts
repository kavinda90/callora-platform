import { getServerSession } from "next-auth";
import { authOptions } from "./auth";

const API_URL = process.env.API_URL || "http://backend:4000/api";

export async function fetchWithAuth(path: string, options: RequestInit = {}) {
  const session = await getServerSession(authOptions);

  // If no session, backend will likely reject, or it's public usage which shouldn't use this util
  const token = session?.user?.accessToken;

  const headers: HeadersInit = {
    "Content-Type": "application/json",
    ...options.headers,
  };

  if (token) {
    (headers as any)["Authorization"] = `Bearer ${token}`;
  }

  // Hard 15s timeout — any longer means an upstream is hung; better to fail
  // fast and surface a real error than to let Caddy/Cloudflare 520 us at 120s.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("upstream timeout (15s)")), 15_000);

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...options,
      headers,
      cache: options.cache || "no-store",
      signal: ac.signal,
      // Disable connection keep-alive on this single request — undici's
      // global dispatcher can poison reusable sockets after a long idle.
      keepalive: false,
    } as RequestInit);
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }

  if (!res.ok) {
    throw new Error(data.error || `API Error: ${res.status} ${res.statusText}`);
  }
  return data;
}

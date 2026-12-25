import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { isDeadSessionResponse, SESSION_EXPIRED_PATH } from "@/lib/deadSession";

const API_URL = process.env.API_URL || "http://backend:4000/api";

// 303 so the browser follows this POST with a GET.
const seeOther = (location: string) =>
  new NextResponse(null, { status: 303, headers: { Location: location } });

/**
 * Downloads the organisation's data (CAL-070). A route handler and not a Server
 * Action, because it passes the file on as it arrives: a large export doesn't
 * fit in this server's memory. POST, so another site can't start one: the
 * session cookie is `SameSite=Lax`.
 */
export async function POST(req: Request) {
  const session = await getServerSession(authOptions);
  const token = session?.user?.accessToken;
  if (!token) return seeOther("/login");

  let res: Response;
  try {
    res = await fetch(`${API_URL}/privacy/export`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: req.signal,
    });
  } catch {
    return seeOther("/settings/data?export=failed");
  }
  if (await isDeadSessionResponse(res)) return seeOther(SESSION_EXPIRED_PATH);
  if (!res.ok || !res.body) return seeOther("/settings/data?export=failed");

  const day = new Date().toISOString().slice(0, 10);
  return new NextResponse(res.body, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="callora-export-${day}.json"`,
      "Cache-Control": "no-store",
    },
  });
}

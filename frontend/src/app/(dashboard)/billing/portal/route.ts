import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { isDeadSessionResponse, SESSION_EXPIRED_PATH } from "@/lib/deadSession";

const API = process.env.API_URL || "http://localhost:4000/api";

// 303 so the browser follows this POST with a GET. Relative, because behind the
// proxy `req.url` carries the server's own host name.
function seeOther(location: string) {
  return new NextResponse(null, { status: 303, headers: { Location: location } });
}

export async function POST() {
  const session: any = await getServerSession(authOptions);
  if (!session?.user?.accessToken) return seeOther("/login");

  let res: Response;
  try {
    res = await fetch(`${API}/billing/portal`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.user.accessToken}`,
      },
    });
  } catch (err) {
    console.error("Billing portal:", err);
    return seeOther("/billing?portal=unavailable");
  }
  if (await isDeadSessionResponse(res)) return seeOther(SESSION_EXPIRED_PATH);

  const data: { url?: string } | null = await res.json().catch(() => null);
  if (!res.ok || !data?.url) {
    console.error("Billing portal: refused with status", res.status);
    return seeOther("/billing?portal=unavailable");
  }
  return NextResponse.redirect(data.url, 303);
}

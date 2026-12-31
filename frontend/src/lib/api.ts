import { getServerSession } from "next-auth";
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import { authOptions } from "./auth";
import { apiUrl } from "./apiUrl";
import { endDeadSession, isDeadSession } from "./deadSession";
import { refusalText } from "./refusal";

/** Pages show an error's text. A network error's own text names our internal address. */
const NO_ANSWER = "Callora didn't answer. Please try again in a moment.";

const API_URL = process.env.API_URL || "http://backend:4000/api";

interface RawResponse {
  status: number;
  statusText: string;
  ok: boolean;
  text: string;
}

// Plain Node http(s) request — sidesteps Next.js 16's instrumented global
// fetch, which has been observed hanging indefinitely on server-side calls
// from Server Actions even though the same upstream responds in <10ms over
// a fresh socket (`node -e fetch(url)` from the same container works fine).
function rawRequest(
  urlStr: string,
  init: { method: string; headers: Record<string, string>; body?: string },
  timeoutMs = 15_000
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const lib = url.protocol === "https:" ? https : http;

    // Explicit Content-Length when sending a body — without it Node uses
    // chunked transfer-encoding, which the edge gateway's body parser rejects
    // with 400 after fixRequestBody runs on the proxied request.
    const headers = { ...init.headers };
    if (init.body !== undefined && headers["Content-Length"] === undefined) {
      headers["Content-Length"] = String(Buffer.byteLength(init.body));
    }

    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname + url.search,
        method: init.method,
        headers,
        agent: false, // brand new socket per request — no pool reuse
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          resolve({
            status,
            statusText: res.statusMessage ?? "",
            ok: status >= 200 && status < 300,
            text,
          });
        });
        res.on("error", failed);
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`upstream timeout (${timeoutMs}ms)`));
    });
    const failed = (err: Error & { code?: string }) => {
      console.error("[api] no answer:", err.code ?? "timeout");
      reject(new Error(NO_ANSWER));
    };
    req.on("error", failed);
    if (init.body) req.write(init.body);
    req.end();
  });
}

/** `explanation` is the API's text for the customer; `message` is its error code. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly explanation?: string,
    readonly status?: number
  ) {
    super(message);
  }
}

export async function fetchWithAuth(path: string, options: RequestInit & { timeoutMs?: number } = {}) {
  const session = await getServerSession(authOptions);
  const token = session?.user?.accessToken;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...((options.headers as Record<string, string>) || {}),
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await rawRequest(apiUrl(API_URL, path), {
    method: (options.method as string) || "GET",
    headers,
    body: options.body as string | undefined,
  }, options.timeoutMs);

  let data: any;
  try {
    data = JSON.parse(res.text);
  } catch {
    data = res.text;
  }

  if (token && isDeadSession(res.status, data)) await endDeadSession();

  if (!res.ok) {
    throw new ApiError(
      data?.error || `API Error: ${res.status} ${res.statusText}`,
      [data?.explanation, data?.message, refusalText(res.status, data)].find((text) => typeof text === "string"),
      res.status
    );
  }
  return data;
}

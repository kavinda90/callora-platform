/**
 * Minimal HTTP client for exercising an Express app over a real socket.
 * Uses node:http rather than fetch, because the routes under test call global
 * fetch (to notification-service) and the tests stub it.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Express } from "express";
import authRouter from "../../routes/auth.js";
import developerKeysRouter from "../../routes/developerKeys.js";
import meRouter from "../../routes/me.js";

export function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  app.use("/api/developer", developerKeysRouter);
  app.use("/api/me", meRouter);
  return app;
}

export interface TestResponse {
  status: number;
  body: any;
}

export async function call(
  app: Express,
  method: string,
  path: string,
  opts: { body?: unknown; token?: string; headers?: Record<string, string> } = {}
): Promise<TestResponse> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  try {
    return await new Promise<TestResponse>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method,
          path,
          headers: {
            ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
            ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
            ...opts.headers,
          },
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (raw += c));
          res.on("end", () => {
            let body: any = raw;
            try {
              body = raw ? JSON.parse(raw) : null;
            } catch {
              /* non-JSON body */
            }
            resolve({ status: res.statusCode ?? 0, body });
          });
        }
      );
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

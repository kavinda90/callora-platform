/**
 * Test-side Svix signer and HTTP client. Deliberately independent of
 * lib/svixVerify.ts so a bug there can't cancel itself out.
 */
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Express } from "express";

export const EMAIL_KEY = Buffer.from("email-route-signing-key-0123456789");
export const INBOUND_KEY = Buffer.from("inbound-route-signing-key-987654321");
export const toSecret = (key: Buffer): string => `whsec_${key.toString("base64")}`;

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function digest(key: Buffer, id: string, ts: string | number, body: string | Buffer): string {
  return crypto
    .createHmac("sha256", key)
    .update(Buffer.concat([Buffer.from(`${id}.${ts}.`), Buffer.from(body)]))
    .digest("base64");
}

export function svixHeaders(
  body: string,
  options: { key: Buffer; id?: string; timestamp?: number },
): Record<string, string> {
  const id = options.id ?? "msg_2Lh9KnT3";
  const ts = String(options.timestamp ?? nowSeconds());
  return {
    "svix-id": id,
    "svix-timestamp": ts,
    "svix-signature": `v1,${digest(options.key, id, ts, body)}`,
  };
}

export interface Reply {
  status: number;
  body: Record<string, unknown> | null;
  text: string;
}

export async function deliver(
  app: Express,
  path: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<Reply>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path,
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers },
        },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => {
            let parsed: Record<string, unknown> | null = null;
            try {
              parsed = JSON.parse(text) as Record<string, unknown>;
            } catch {
              parsed = null;
            }
            resolve({ status: res.statusCode ?? 0, body: parsed, text });
          });
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

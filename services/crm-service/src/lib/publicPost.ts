/**
 * POST to a URL a tenant supplied, without letting it reach an internal address.
 *
 * - only https (http too when NODE_ENV is "development"), no credentials in the
 *   URL, and no port below 1024 other than the scheme's own;
 * - every address the name resolves to must be public, and the connection gets
 *   exactly the addresses that were checked;
 * - redirects are not followed, no connection is reused, no environment proxy;
 * - one time limit for the whole exchange, and only the start of the answer is read.
 *
 * Errors carry a code only, never the URL, an address or the answer.
 */
import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import {
  checkedUrl,
  destinationChecks,
  guardedLookup,
  requestErrorCode,
  DestinationNotAllowedError,
  PublicRequestError,
  type DestinationChecks,
} from "@callora/shared";

const ANSWER_TEXT_MAX = 1000;
/** Bytes taken off the wire at most, so a compressed answer that yields no text ends too. */
const ANSWER_BYTES_MAX = 64 * 1024;
const TIMEOUT_MS = 10_000;

export interface PublicPostRequest {
  headers: Record<string, string>;
  body: string;
}

export interface PublicPostResponse {
  status: number;
  /** The first 1000 characters; empty for a redirect or an unknown encoding. */
  text: string;
}

export interface PublicPostDependencies extends DestinationChecks {
  timeoutMs: number;
}

const defaults: PublicPostDependencies = {
  ...destinationChecks,
  timeoutMs: TIMEOUT_MS,
};

function decompressor(encoding: string): (NodeJS.ReadWriteStream & Readable) | null {
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      return null;
  }
}

export function createPublicPost(overrides: Partial<PublicPostDependencies> = {}) {
  const deps: PublicPostDependencies = { ...defaults, ...overrides };

  return async function (rawUrl: string, { headers, body }: PublicPostRequest): Promise<PublicPostResponse> {
    const url = checkedUrl(rawUrl, deps, process.env.NODE_ENV === "development");
    const payload = Buffer.from(body);

    return new Promise<PublicPostResponse>((resolve, reject) => {
      let settled = false;
      let status: number | null = null;
      let text = "";
      let inflate: ReturnType<typeof decompressor> = null;

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.destroy();
        inflate?.destroy();
        // Once the status is here the customer has the event: what goes wrong
        // with the rest of the answer must not send it again.
        if (status !== null) {
          // Postgres can't store half of a character that the cut went through.
          resolve({ status, text: text.slice(0, ANSWER_TEXT_MAX).replace(/[\ud800-\udbff]$/, "") });
        } else {
          reject(error ?? new PublicRequestError("REQUEST_FAILED"));
        }
      };

      const send = url.protocol === "https:" ? https.request : http.request;
      const req = send(url, {
        method: "POST",
        agent: false,
        lookup: guardedLookup(deps),
        // The names, values and order `fetch` sent before; only `connection` differs.
        headers: {
          host: url.host,
          connection: "close",
          ...headers,
          accept: "*/*",
          "accept-language": "*",
          "sec-fetch-mode": "cors",
          "user-agent": "node",
          "accept-encoding": "gzip, deflate",
          "content-length": String(payload.length),
        },
      });
      const timer = setTimeout(() => finish(new PublicRequestError("TIMEOUT")), deps.timeoutMs);

      req.on("error", (err) =>
        finish(
          err instanceof DestinationNotAllowedError || err instanceof PublicRequestError
            ? err
            : new PublicRequestError(requestErrorCode(err))
        )
      );
      // Also covers an upgrade answer, which ends the request without a response.
      req.on("close", () => {
        if (status === null) finish();
      });

      req.on("response", (res) => {
        status = res.statusCode ?? 0;
        res.on("error", () => finish());
        if (status >= 300 && status < 400) return finish();

        const encoding = (res.headers["content-encoding"] ?? "identity").trim().toLowerCase();
        inflate = encoding === "identity" ? null : decompressor(encoding);
        if (encoding !== "identity" && !inflate) return finish();

        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received >= ANSWER_BYTES_MAX) finish();
        });
        res.on("aborted", () => finish());

        const source: Readable = inflate ? res.pipe(inflate) : res;
        const decoder = new TextDecoder();
        source.on("data", (chunk: Buffer) => {
          if (settled) return;
          text += decoder.decode(chunk, { stream: true });
          if (text.length >= ANSWER_TEXT_MAX) finish();
        });
        source.on("error", () => finish());
        source.on("end", () => {
          if (settled) return;
          text += decoder.decode();
          finish();
        });
      });

      req.end(payload);
    });
  };
}

export const postPublic = createPublicPost();

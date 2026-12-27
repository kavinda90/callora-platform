/**
 * Reads the start of a public web page whose address someone else supplied, such as
 * the website in a lead's notes (CAL-238). Every step, redirects included, may only
 * connect to a public address; see `publicDestination.ts` in shared.
 */
import http from "node:http";
import https from "node:https";
import {
  checkedUrl,
  destinationChecks,
  guardedLookup,
  requestErrorCode,
  DestinationNotAllowedError,
  PublicRequestError,
  type DestinationChecks,
} from "@callora/shared";

const MAX_REDIRECTS = 3;

export interface PublicPageDependencies extends DestinationChecks {
  /** For all steps together. */
  timeoutMs: number;
  maxBytes: number;
}

const defaults: PublicPageDependencies = { ...destinationChecks, timeoutMs: 8_000, maxBytes: 250 * 1024 };

type Step = { html: string } | { redirect: string } | null;

function step(url: URL, deps: PublicPageDependencies, signal: AbortSignal): Promise<Step> {
  return new Promise<Step>((resolve, reject) => {
    const request = url.protocol === "https:" ? https.request : http.request;
    const req = request(
      url,
      {
        agent: false,
        lookup: guardedLookup(deps),
        signal,
        headers: {
          accept: "text/html",
          // Nothing to unpack, so the limit below is that of the text as well.
          "accept-encoding": "identity",
          "user-agent": "Mozilla/5.0 (compatible; CalloraBot/1.0; +https://callora.com/bot)",
        },
      },
      (res) => {
        const done = (result: Step) => {
          resolve(result);
          req.destroy();
        };
        const status = res.statusCode ?? 0;
        const { location } = res.headers;
        if (status >= 300 && status < 400) return done(location ? { redirect: location } : null);
        const packed = (res.headers["content-encoding"] ?? "identity").trim().toLowerCase() !== "identity";
        const html = /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(res.headers["content-type"] ?? "");
        if (status < 200 || status >= 300 || packed || !html) return done(null);

        const chunks: Buffer[] = [];
        let left = deps.maxBytes;
        const text = () => done({ html: new TextDecoder().decode(Buffer.concat(chunks)) });
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk.subarray(0, left));
          left -= chunk.length;
          if (left <= 0) text();
        });
        res.on("end", text);
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    // Also an answer that isn't one, such as an upgrade. Without effect once settled.
    req.on("close", () => reject(new PublicRequestError("REQUEST_FAILED")));
    req.end();
  });
}

/** Null for anything that isn't a page. Errors hold a code only, never the address. */
export async function readPublicPage(
  address: string,
  overrides: Partial<PublicPageDependencies> = {},
): Promise<string | null> {
  const deps = { ...defaults, ...overrides };
  const signal = AbortSignal.timeout(deps.timeoutMs);
  let url = checkedUrl(address, deps, true);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const result = await step(url, deps, signal);
      if (!result) return null;
      if ("html" in result) return result.html;
      if (!URL.canParse(result.redirect, url)) return null;
      url = checkedUrl(new URL(result.redirect, url).href, deps, true);
    }
    return null;
  } catch (err) {
    if (err instanceof DestinationNotAllowedError || err instanceof PublicRequestError) throw err;
    throw new PublicRequestError(signal.aborted ? "TIMEOUT" : requestErrorCode(err));
  }
}

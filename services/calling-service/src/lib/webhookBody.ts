import type { NextFunction, Request, Response } from "express";

/**
 * CAL-088 — a public route that has to read a body before it can check its
 * signature. This process also runs billing and email, so strangers must not be
 * able to fill its memory: nothing is unpacked, few bodies are read at once, and
 * each is copied into one buffer (kept as they come, a million tiny chunks would
 * take hundreds of megabytes).
 */
const MAX_BYTES = 2_000_000;
const READ_MS = 10_000;
const STRANGERS = 40;
const STRANGERS_PER_ADDRESS = 10;
/** For addresses that have sent a valid signature, so that strangers can't keep Vapi out. */
const KNOWN = 40;
const KNOWN_ADDRESSES = 200;

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function readBody(req: Request): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let body = Buffer.allocUnsafe(Math.min(Number(req.headers["content-length"]) || 16_384, MAX_BYTES));
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      if (size + chunk.length > MAX_BYTES) {
        req.pause();
        return reject(new Refused(413, "Too large"));
      }
      if (size + chunk.length > body.length) {
        const larger = Buffer.allocUnsafe(Math.min(MAX_BYTES, Math.max(body.length * 2, size + chunk.length)));
        body.copy(larger, 0, 0, size);
        body = larger;
      }
      chunk.copy(body, size);
      size += chunk.length;
    });
    req.once("end", () => resolve(body.subarray(0, size)));
    req.once("error", reject);
    req.once("close", () => reject(new Refused(400, "Incomplete")));
  });
}

/** Puts the raw body in `req.body`, or answers: 401, 413, 415 or 503. */
export function signedBody(signatureHeader: string, verify: (body: Buffer, signature: string) => boolean) {
  const reading = { known: 0, strangers: 0 };
  const perAddress = new Map<string, number>();
  const known = new Set<string>();

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const refuse = (status: number, error: string) => {
      if (res.headersSent || res.destroyed) return;
      // What is still arriving is not read.
      res.set("Connection", "close");
      res.status(status).json({ error });
    };
    const signature = req.headers[signatureHeader];
    if (typeof signature !== "string" || !/^(sha256=)?[0-9a-f]{64}$/i.test(signature)) {
      return refuse(401, "Invalid webhook signature");
    }
    if (Number(req.headers["content-length"]) > MAX_BYTES) return refuse(413, "Too large");
    if ((req.headers["content-encoding"] ?? "identity") !== "identity") return refuse(415, "Not unpacked");

    // The last one is set by Caddy; those before it can be made up. Without a
    // proxy there is none, and only the total counts.
    const address = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()!.trim();
    const pool = known.has(address) ? "known" : "strangers";
    const own = perAddress.get(address) ?? 0;
    const full =
      pool === "known"
        ? reading.known >= KNOWN
        : reading.strangers >= STRANGERS || (address !== "" && own >= STRANGERS_PER_ADDRESS);
    if (full) return refuse(503, "Busy, send it again");

    reading[pool]++;
    if (pool === "strangers") perAddress.set(address, own + 1);
    const timer = setTimeout(() => req.destroy(), READ_MS);
    timer.unref();
    let body: Buffer;
    try {
      body = await readBody(req);
    } catch (err) {
      return refuse(err instanceof Refused ? err.status : 400, err instanceof Refused ? err.message : "Incomplete");
    } finally {
      clearTimeout(timer);
      reading[pool]--;
      if (pool === "strangers") {
        const left = (perAddress.get(address) ?? 1) - 1;
        if (left > 0) perAddress.set(address, left);
        else perAddress.delete(address);
      }
    }
    if (!verify(body, signature)) return refuse(401, "Invalid webhook signature");

    if (address) {
      // The one unused for longest goes first.
      known.delete(address);
      known.add(address);
      if (known.size > KNOWN_ADDRESSES) known.delete(known.values().next().value!);
    }
    req.body = body;
    next();
  };
}

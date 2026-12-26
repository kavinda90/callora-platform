import express, { type NextFunction, type Request, type Response } from "express";

/**
 * CAL-088 — a public route that has to read a body before it can check its
 * signature. This process also runs billing and email, so strangers must not be
 * able to fill its memory: nothing is unpacked, and few bodies are read at once.
 */
const MAX_BYTES = 2_000_000;
const READ_MS = 10_000;
const AT_ONCE = 60;
const AT_ONCE_PER_ADDRESS = 10;

const readRaw = express.raw({ type: "*/*", limit: MAX_BYTES, inflate: false });

export function signedBody(signatureHeader: string) {
  let reading = 0;
  const perAddress = new Map<string, number>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const refuse = (status: number, error: string) => {
      // What is still arriving is not read.
      res.set("Connection", "close");
      res.status(status).json({ error });
    };
    const signature = req.headers[signatureHeader];
    if (typeof signature !== "string" || !/^(sha256=)?[0-9a-f]{64}$/i.test(signature)) {
      return refuse(401, "Invalid webhook signature");
    }
    if (Number(req.headers["content-length"]) > MAX_BYTES) return refuse(413, "Too large");

    // Caddy sets it to the caller's address; without a proxy only the total counts.
    const address = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()!.trim();
    const own = perAddress.get(address) ?? 0;
    if (reading >= AT_ONCE || (address && own >= AT_ONCE_PER_ADDRESS)) return refuse(503, "Busy, send it again");

    reading++;
    if (address) perAddress.set(address, own + 1);
    let open = true;
    const done = () => {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      reading--;
      const left = (perAddress.get(address) ?? 1) - 1;
      if (left > 0) perAddress.set(address, left);
      else perAddress.delete(address);
    };
    const timer = setTimeout(() => req.destroy(), READ_MS);
    timer.unref();
    res.once("close", done);

    readRaw(req, res, (err?: unknown) => {
      done();
      next(err);
    });
  };
}

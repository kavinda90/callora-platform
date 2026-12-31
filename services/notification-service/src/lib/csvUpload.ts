import type { NextFunction, Request, Response } from "express";
import multer from "multer";

const MAX_BYTES = 10 * 1024 * 1024;
const upload = multer({ limits: { fileSize: MAX_BYTES } }).single("file");

/** One file in memory. A file that can't be taken is the sender's mistake, not a 500 (CAL-317). */
export function csvUpload(req: Request, res: Response, next: NextFunction): void {
  upload(req, res, (err: unknown) => {
    if (!err) return next();
    if ((err as { code?: unknown }).code === "LIMIT_FILE_SIZE") {
      return void res.status(413).json({ error: "FILE_TOO_LARGE", limit: MAX_BYTES });
    }
    res.status(400).json({ error: "Upload failed" });
  });
}

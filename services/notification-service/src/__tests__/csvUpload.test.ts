/** CAL-317 — an email list file that is too large, or an upload that breaks, isn't a server error. */
import express from "express";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { csvUpload } from "../lib/csvUpload.js";

it.each([
  ["a file that fits", "file", 1024, 200, { size: 1024 }],
  ["a file over 10 MB", "file", 10 * 1024 * 1024 + 1, 413, { error: "FILE_TOO_LARGE", limit: 10 * 1024 * 1024 }],
  ["a file in another field", "other", 1024, 400, { error: "Upload failed" }],
] as const)("%s", async (_what, field, size, status, body) => {
  const app = express();
  app.post("/", csvUpload, (req, res) => void res.json({ size: req.file?.size }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  try {
    const form = new FormData();
    form.append(field, new Blob([new Uint8Array(size)]), "list.csv");
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: "POST", body: form });
    expect([res.status, await res.json()]).toEqual([status, body]);
  } finally {
    server.close();
  }
});

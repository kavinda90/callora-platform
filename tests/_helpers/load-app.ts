/** CAL-086 — load a real service or bundle entry point without listening. */
import express, { type Express } from "express";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { ROOT } from "./crash-guard";

export async function loadApp(entry: string): Promise<Express> {
  const proto = express.application as unknown as { listen: unknown };
  const { listen } = proto;
  let app: Express | undefined;
  proto.listen = function (this: Express) {
    app = this;
    return Object.assign(new EventEmitter(), { close: () => undefined });
  };
  try {
    await import(/* @vite-ignore */ join(ROOT, entry));
  } finally {
    proto.listen = listen;
  }
  if (!app) throw new Error(`${entry} did not call app.listen`);
  return app;
}

/** CAL-081 — the calls every entry point already makes register it for the shared shutdown. */
import { describe, expect, it, vi } from "vitest";
import express from "express";
import { trackServer, trackWorker } from "../shared/src/shutdown";
import { guardApp, watchWorker } from "../shared/src/observability/wire";

vi.mock("../shared/src/shutdown", () => ({ trackServer: vi.fn(), trackWorker: vi.fn() }));

describe("shutdown registration", () => {
  it("watchWorker hands the worker over", () => {
    const worker = { name: "q", on: vi.fn(), close: vi.fn(async () => {}) };
    watchWorker(worker, "test");
    expect(trackWorker).toHaveBeenCalledWith(worker);
  });

  it("guardApp hands over the server the app listens with", async () => {
    const app = express();
    guardApp(app, "test")();
    const server = app.listen(0, "127.0.0.1");
    expect(trackServer).toHaveBeenCalledWith(server);
    await new Promise((resolve) => server.close(resolve));
  });
});

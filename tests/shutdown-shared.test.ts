/** CAL-081 — the order and the time limits of the shared shutdown. No real signal or exit. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import { createShutdown, type ShutdownDeps } from "../shared/src/shutdown";

vi.mock("../shared/src/observability/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(enabled = true) {
  const signals = new Map<string, () => void>();
  const exit = vi.fn<(code: number) => void>();
  const flush = vi.fn(async () => undefined as unknown);
  const onSignal = vi.fn<ShutdownDeps["onSignal"]>((signal, listener) => void signals.set(signal, listener));
  const shutdown = createShutdown({ enabled, exit, flush, onSignal });
  const server = { close: vi.fn((done: () => void) => done()), closeIdleConnections: vi.fn() };
  return { shutdown, signals, exit, flush, onSignal, server };
}
const never = () => ({ close: vi.fn(() => new Promise<void>(() => {})) });
const quick = () => ({ close: vi.fn(async () => undefined) });

describe("shutdown", () => {
  it("takes the signals once, when the first worker is tracked, and never for a server alone", () => {
    const t = setup();
    t.shutdown.trackServer(t.server);
    expect(t.onSignal).not.toHaveBeenCalled();
    t.shutdown.trackWorker(quick());
    t.shutdown.trackWorker(quick());
    expect(t.onSignal.mock.calls.map((c) => c[0])).toEqual(["SIGTERM", "SIGINT"]);
  });

  it("takes no signal when disabled, as under test", () => {
    const t = setup(false);
    t.shutdown.trackWorker(quick());
    expect(t.onSignal).not.toHaveBeenCalled();
  });

  it("aborts stopping, closes everything once and exits 0 as soon as all is closed", async () => {
    const t = setup();
    const worker = quick();
    t.shutdown.trackServer(t.server);
    t.shutdown.trackWorker(worker);
    t.signals.get("SIGTERM")!();
    t.signals.get("SIGINT")!();
    expect(t.shutdown.stopping.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(worker.close).toHaveBeenCalledTimes(1);
    expect(t.server.close).toHaveBeenCalledTimes(1);
    expect(t.flush).toHaveBeenCalledWith(2_000);
    expect(t.exit.mock.calls).toEqual([[0]]);
    expect(t.shutdown.giveUp.aborted).toBe(false);
  });

  it("gives up on a pending request at 12 s and exits at 20 s", async () => {
    const t = setup();
    t.shutdown.trackWorker(never());
    t.signals.get("SIGTERM")!();
    await vi.advanceTimersByTimeAsync(11_999);
    expect(t.shutdown.giveUp.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.shutdown.giveUp.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(t.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.exit.mock.calls).toEqual([[0]]);
  });

  it("exits within 22 s even if the flush hangs, and survives a close that fails", async () => {
    const t = setup();
    t.flush.mockImplementation(() => new Promise(() => {}));
    t.shutdown.trackWorker({ close: () => Promise.reject(new Error("redis")) });
    t.shutdown.trackWorker({
      close: () => {
        throw new Error("redis");
      },
    });
    t.signals.get("SIGTERM")!();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.exit.mock.calls).toEqual([[0]]);
  });

  it("closes connections that become idle later", async () => {
    const t = setup();
    t.shutdown.trackServer(t.server);
    t.shutdown.trackWorker(never());
    t.signals.get("SIGTERM")!();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.server.closeIdleConnections.mock.calls.length).toBeGreaterThan(3);
  });
});

describe("wiring", () => {
  it("watchWorker tracks the worker and guardApp the server", async () => {
    const shared = await import("../shared/src/shutdown");
    const { guardApp, watchWorker } = await import("../shared/src/observability/wire");
    const worker = vi.spyOn(shared, "trackWorker");
    const server = vi.spyOn(shared, "trackServer");
    const fake = { name: "q", on: () => undefined, close: async () => undefined };
    watchWorker(fake, "test");
    expect(worker).toHaveBeenCalledWith(fake);

    vi.useRealTimers();
    const app = express();
    guardApp(app, "test")();
    const listening = app.listen(0, "127.0.0.1");
    expect(server).toHaveBeenCalledWith(listening);
    await new Promise<void>((r) => listening.close(() => r()));
  });
});

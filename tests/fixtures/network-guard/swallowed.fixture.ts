// Run by tests/no-outside-network.test.ts: each of these must FAIL, although
// nothing here lets the error out.
import { describe, it } from "vitest";

describe("swallowed", () => {
  it("a fetch whose error is caught", async () => {
    await fetch("https://example.invalid/").catch(() => undefined);
  });

  it("a fetch nobody waits for", () => {
    fetch("http://192.0.2.1/").catch(() => undefined);
  });

  it("loopback, which passes", async () => {
    await fetch("http://127.0.0.1:1/").catch(() => undefined);
  });
});

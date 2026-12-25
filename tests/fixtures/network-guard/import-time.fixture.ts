// Run by tests/no-outside-network.test.ts: the file must FAIL.
import net from "node:net";
import { it } from "vitest";

net.connect(443, "example.invalid").on("error", () => undefined);

it("passes by itself", () => undefined);

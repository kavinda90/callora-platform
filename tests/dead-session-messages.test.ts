/**
 * CAL-023: the frontend signs a user out on exact 401 texts from the backend. If
 * either side is reworded alone, a user with a dead session gets stuck again.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

const read = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8");

const list = read("frontend/src/lib/deadSession.ts").match(/DEAD_SESSION_ERRORS = new Set\(\[([\s\S]*?)\]\)/);
const frontend = [...(list?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();

describe("dead-session messages", () => {
  it("the frontend list is exactly what the backend sends for a dead token", () => {
    const shared = read("shared/src/auth/index.ts");
    const gateway = read("services/api-gateway/src/middleware/tenantAuth.ts");
    const backend = [
      shared.match(/TOKEN_REVOKED = \{[^}]*error: "([^"]+)"/)?.[1],
      shared.match(/INVALID_TOKEN = \{[^}]*error: "([^"]+)"/)?.[1],
      gateway.match(/status\(401\)\.json\(\{ error: "(Invalid[^"]+)"/)?.[1],
    ];
    expect(backend).not.toContain(undefined);
    expect(frontend).toEqual([...backend].sort());
  });
});

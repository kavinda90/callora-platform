import { describe, expect, it } from "vitest";
import { storedBlock } from "../frontend/src/lib/storedBlock";

describe("the blocked screen from the stored status (CAL-144)", () => {
  it.each(["open", "blocked"])("deletion check says %s: only overdue and suspended", (kind) => {
    expect(["PAST_DUE", "SUSPENDED", "ACTIVE", "TRIAL", "CANCELED", null, undefined].map((s) => storedBlock(kind, s)))
      .toEqual(["PAST_DUE", "SUSPENDED", null, null, null, null, null]);
  });

  it.each([null, "unfinished", "closed", "not-admin", "busy", "unavailable"])("%s: never", (kind) => {
    expect(storedBlock(kind, "PAST_DUE")).toBeNull();
  });
});

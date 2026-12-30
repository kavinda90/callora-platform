/** Which numbers may be called at all: format, premium numbers and countries. Pure code, no database. */
import { describe, it, expect } from "vitest";
import { complianceCheck, classifyNumber } from "../index.js";

describe("classifyNumber", () => {
  it("classifies standard NANP", () => {
    expect(classifyNumber("+14155551234").kind).toBe("standard");
  });
  it("flags premium 1-900", () => {
    expect(classifyNumber("+19005551234").kind).toBe("premium");
  });
  it("flags premium 1-976", () => {
    expect(classifyNumber("+19765551234").kind).toBe("premium");
  });
  it("flags international", () => {
    expect(classifyNumber("+447700900123").kind).toBe("international");
  });
  it("rejects invalid format", () => {
    expect(classifyNumber("415-555-1234").kind).toBe("invalid");
    expect(classifyNumber("+0123").kind).toBe("invalid");
  });
});

describe("complianceCheck", () => {
  it("blocks premium numbers", async () => {
    const r = await complianceCheck("+19005551234", "org_1");
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe("premium_rate_blocked");
  });

  it("blocks invalid formats", async () => {
    const r = await complianceCheck("notaphone", "org_1");
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe("invalid_phone_format");
  });

  it("allows a clean standard US number", async () => {
    const r = await complianceCheck("+14155551234", "org_1");
    expect(r.allowed).toBe(true);
  });

  it("blocks a country Callora doesn't call", async () => {
    const r = await complianceCheck("+447700900123", "org_1");
    expect(r).toEqual({ allowed: false, reason: "country_not_called" });
  });
});

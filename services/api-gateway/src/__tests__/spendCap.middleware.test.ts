import { describe, it, expect, vi, beforeEach } from "vitest";

const fetchMock = vi.fn();
(globalThis as any).fetch = fetchMock;

import { FREE_CAMPAIGN_PATHS, spendCap } from "../middleware/spendCap.js";

function makeReqRes(opts: { method?: string; orgId?: string } = {}) {
  const req: any = {
    method: opts.method ?? "POST",
    headers: opts.orgId ? { "x-organization-id": opts.orgId } : {},
  };
  const res: any = {
    statusCode: 200,
    headersSent: false,
    _body: undefined as any,
    _headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: any) {
      this._body = body;
      return this;
    },
    setHeader(k: string, v: string) {
      this._headers[k] = v;
    },
  };
  const next = vi.fn();
  return { req, res, next };
}

beforeEach(() => {
  fetchMock.mockReset();
});

describe("spendCap middleware", () => {
  it("returns 402 when billing-service responds 402", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 402,
      json: async () => ({ scope: "daily", capCents: 1000 }),
    });

    const mw = spendCap({ action: "call-trigger" });
    const { req, res, next } = makeReqRes({ orgId: "org_a" });
    await mw(req, res, next);

    expect(res.statusCode).toBe(402);
    expect(res._body).toMatchObject({
      error: "spend_cap_exceeded",
      scope: "daily",
      capCents: 1000,
      action: "call-trigger",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    ["no answer", () => Promise.reject(new Error("ECONNREFUSED"))],
    ["a 500", () => Promise.resolve({ ok: false, status: 500, json: async () => ({}) })],
  ])("refuses with a reason when the check fails: %s (CAL-180)", async (_name, answer) => {
    fetchMock.mockImplementation(answer);
    const { req, res, next } = makeReqRes({ orgId: "org_b" });
    await spendCap({ action: "campaign-run" })(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(503);
    expect(res._body).toMatchObject({ error: "spend_cap_check_failed", explanation: expect.any(String) });
  });

  it("an error of a later handler is not taken for an outage", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    const { req, res } = makeReqRes({ orgId: "org_b" });
    const later = () => {
      throw new Error("later");
    };
    await expect(spendCap({ action: "campaign-run" })(req, res, later)).rejects.toThrow("later");
    expect(res.statusCode).toBe(200);
  });

  it.each([
    ["/", true], ["/c1/import", true], ["/c1/cancel", true], ["/c1/cancel/", true],
    ["/c1/call", false], ["/c1/call-leads", false], ["/c1/scrape", false], ["/c1/followups", false],
    ["/c1", false], ["//", false], ["/c1/x/cancel", false], ["/c1/cancel/call", false], ["/c1/cancelled", false],
  ])("campaigns%s works without the check: %s", async (path, free) => {
    fetchMock.mockRejectedValue(new Error("down"));
    const { req, res, next } = makeReqRes({ orgId: "org_b" });
    (req as unknown as { path: string }).path = path;
    await spendCap({ action: "campaign-run", free: FREE_CAMPAIGN_PATHS })(req, res, next);
    expect(next).toHaveBeenCalledTimes(free ? 1 : 0);
  });

  it("passes through without checking when no x-organization-id header", async () => {
    const mw = spendCap({ action: "call-trigger" });
    const { req, res, next } = makeReqRes({});
    await mw(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips on disallowed methods (GET)", async () => {
    const mw = spendCap({ action: "call-trigger" });
    const { req, res, next } = makeReqRes({ method: "GET", orgId: "org_x" });
    await mw(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

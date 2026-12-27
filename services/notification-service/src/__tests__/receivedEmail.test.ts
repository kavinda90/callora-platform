/**
 * CAL-031 — reading what a reply says from Resend's API: the real client, with a
 * stand-in for `fetch`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getReceivedEmail } from "../lib/resendClient.js";

vi.mock("@callora/shared", async () => ({ ...(await vi.importActual<object>("@callora/shared")), giveUp: new AbortController().signal }));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "test-key" }));

const fetchMock = vi.fn<typeof fetch>();
const answer = (body: unknown, status = 200) => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("getReceivedEmail", () => {
  it("asks for the one email, without its pictures", async () => {
    answer({ object: "email", id: "mail-1", text: "caf\u00e9", html: "<p>x</p>", headers: {} });
    expect(await getReceivedEmail("mail-1")).toEqual({ text: "caf\u00e9", html: "<p>x</p>" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.resend.com/emails/receiving/mail-1?html_format=cid");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "GET", redirect: "manual" });
  });

  it("an email without text is empty, not an error", async () => {
    answer({ object: "email", text: null, html: null });
    expect(await getReceivedEmail("mail-1")).toEqual({ text: "", html: "" });
  });

  it.each([null, "oops", { message: "fine" }])("another kind of answer (%j) is an error", async (body) => {
    answer(body);
    await expect(getReceivedEmail("mail-1")).rejects.toThrow();
  });

  it("a refusal keeps its status", async () => {
    answer({ name: "not_found" }, 404);
    await expect(getReceivedEmail("mail-1")).rejects.toMatchObject({ name: "ResendError", status: 404 });
  });

  it.each([undefined, null, "", "../domains", "a?b", "a/b", 7])("the id %j is never sent", async (id) => {
    await expect(getReceivedEmail(id)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops reading after 5 MB", async () => {
    let sent = 0;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        sent++;
        c.enqueue(new Uint8Array(1024 * 1024));
      },
      cancel,
    });
    fetchMock.mockResolvedValueOnce(new Response(body));
    await expect(getReceivedEmail("mail-1")).rejects.toMatchObject({ name: "ResendTooLargeError" });
    expect(sent).toBeLessThan(9);
    expect(cancel).toHaveBeenCalled();
  });

  it("gives up after 8 seconds", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementationOnce(
        (_url, init) => new Promise((_r, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted")))),
      );
      const asked = expect(getReceivedEmail("mail-1")).rejects.toThrow("aborted");
      await vi.advanceTimersByTimeAsync(8_000);
      await asked;
    } finally {
      vi.useRealTimers();
    }
  });
});

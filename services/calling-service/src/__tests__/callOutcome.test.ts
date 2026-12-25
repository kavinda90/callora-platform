/** CAL-165 — a refusal is never read as interest or a booking. */
import { describe, expect, it } from "vitest";
import { callOutcome } from "../lib/callOutcome.js";

const judge = (words: Partial<Parameters<typeof callOutcome>[0]>) =>
  callOutcome({ status: "COMPLETED", summary: null, transcript: null, booked: false, ...words });
const user = (text: string) => judge({ transcript: `AI: Are you interested? Can I book a demo or call back?\nUser: ${text}` });

describe("callOutcome", () => {
  it.each([
    "I'm not interested.", "Not interested", "we're not really very interested", "I am NOT at all interested",
    "We aren't interested", "We aren’t interested", "no longer interested", "I have no interest", "we don't need that",
    "No thanks", "No, thank you.",
  ])("refusal: %s", (text) => expect(user(text)).toBe("NOT_INTERESTED"));

  it.each([
    "Stop calling me", "Don’t call again", "please do not call", "Remove me from your list", "take us off the list",
    "I was interested in a demo, but stop calling now",
  ])("opt-out: %s", (text) => expect(user(text)).toBe("NOT_INTERESTED"));

  it("an opt-out wins over a booking, a booking over a refusal", () => {
    expect(judge({ transcript: "User: stop calling me", booked: true })).toBe("NOT_INTERESTED");
    expect(judge({ transcript: "User: not interested in the big plan, but Tuesday is fine", booked: true })).toBe("BOOKED");
  });

  it.each(["Yes, I'm interested", "can you call me back tomorrow", "send me some more info", "let's schedule a meeting"])(
    "interest without a booking is not a booking: %s", (text) => expect(user(text)).toBe("INTERESTED"),
  );

  it.each(["Who is this?", "Hello? Hello?", ""])("our own questions are not the person's interest: %j", (text) =>
    expect(user(text)).toBe("OTHER"),
  );

  it("reads turns on one line, turns of several lines, and no labels", () => {
    expect(judge({ transcript: "AI: Interested in a demo? User: No interest. AI: OK." })).toBe("NOT_INTERESTED");
    expect(judge({ transcript: "User: well\nnot interested\nAI: a demo?\nor a meeting?" })).toBe("NOT_INTERESTED");
    expect(judge({ transcript: "AI: hello\na demo?\nUser: who?" })).toBe("OTHER");
    expect(judge({ transcript: "they were not interested" })).toBe("NOT_INTERESTED");
  });

  it("uses the summary", () => {
    expect(judge({ summary: "The prospect was not interested and asked not to be contacted." })).toBe("NOT_INTERESTED");
    expect(judge({ summary: "Interested; wants a demo." })).toBe("INTERESTED");
    expect(judge({ summary: "Booked a meeting." })).toBe("INTERESTED"); // no booking exists
  });

  it.each(["NO_ANSWER", "VOICEMAIL"])("%s", (status) =>
    expect(judge({ status, transcript: "User: leave a message, we will call back" })).toBe("NO_ANSWER"),
  );
});

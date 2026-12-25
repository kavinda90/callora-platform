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
    "Take my number off your list", "Quit calling me", "Please leave me alone", "dont call me again",
    "stop phoning me", "stop bothering us", "stop all calls", "No more calls please", "lose my number",
    "delete my phone number", "get me off your list", "I want to opt out", "opt me out", "don't you ever call me",
    "please don't keep calling", "stop\ncalling", "I don't want any more emails", "go away",
  ])("opt-out: %s", (text) => expect(user(text)).toBe("NOT_INTERESTED"));

  it.each([
    "Asked to be removed from the calling list.", "The user requested no further calls.",
    "The person asked the AI not to call again.", "Asked to stop receiving calls.",
    "The lead does not want to be contacted.", "The customer opted out.",
  ])("opt-out in the summary: %s", (summary) => expect(judge({ summary, booked: true })).toBe("NOT_INTERESTED"));

  it.each([
    "Let's get this going, book me in", "Yes, take me through the demo", "Can you call me back? Now is not a good time.",
    "Don't worry, a demo is fine", "Get me the details about the meeting", "I'm interested, what's your number?",
  ])("not an opt-out: %s", (text) => expect(user(text)).toBe("INTERESTED"));

  it.each([
    "I don't want a demo", "we're not looking to book a demo", "not, uh, interested", "I don't think we'd be interested",
  ])("a refusal that names what is refused: %s", (text) => expect(user(text)).toBe("NOT_INTERESTED"));
  it.each(["Refused to book a meeting.", "The user expressed disinterest in a demo."])("the same in a summary: %s", (summary) =>
    expect(judge({ summary })).toBe("NOT_INTERESTED"),
  );

  it.each(["Human", "Caller", "Lead", "User (Bob)"])("reads the lines of %s", (label) => {
    expect(judge({ transcript: `AI: a demo?\n${label}: remove me` })).toBe("NOT_INTERESTED");
  });
  it("reads a list of turns stored as JSON, without our own", () => {
    const turns = (text: string) => JSON.stringify([{ role: "assistant", content: "a demo? or do not call?" }, { role: "user", content: text }]);
    expect(judge({ transcript: turns("ok\nremove me") })).toBe("NOT_INTERESTED");
    expect(judge({ transcript: turns("who is this") })).toBe("OTHER");
    expect(judge({ transcript: "[broken not interested" })).toBe("NOT_INTERESTED");
  });
  it("stays fast on a long call", () => {
    const started = Date.now();
    for (const text of ["don't you ever please ", "stop the ", "not a, ", "take my own ", "no more x "]) user(text.repeat(10_000));
    expect(Date.now() - started).toBeLessThan(1000);
  });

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

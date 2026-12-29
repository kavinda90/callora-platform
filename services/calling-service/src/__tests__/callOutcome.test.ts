/** CAL-165 — a refusal is never read as interest or a booking. */
import { describe, expect, it } from "vitest";
import { callOutcome, clearlyAskedToStop } from "../lib/callOutcome.js";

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
    "please stop", "Stop.", "stop it", "stop trying to call me", "stop fucking calling me", "stop dialing", "you can't call me",
    "don't send me emails", "delete me", "stop calling, I told you that you're not to call",
    // CAL-088 review
    "Please, stop", "Please, stop.", "Stop, please", "I said stop", "Uh, stop.", "No calls", "Look, no calls.", "I want off your list",
    "Don't you dare call me", "You shouldn't be calling me", "I'd rather you didn't call", "I don't want any more of these calls",
    "I don't consent to these calls", "I revoke my consent", "I withdraw my permission", "cease and desist", "Add me to the no call list",
    "I'm going to block this number", "Please discontinue calling", "stop reaching out",
    // CAL-282 review
    "I don't want to hear from you people again", "I never want to hear from you again", "I don't ever want to hear from any of you",
    "Never try this number again", "don't use my number", "stop trying our office line",
    "You can't be calling this number", "End these calls", "Scrub my number", "I don't accept calls like this", "No llames",
    "No me llame más", "no me vuelva a llamar", "No quiero más llamadas", "deje de llamar", "Quíteme de la lista", "borre mi número",
  ])("opt-out: %s", (text) => expect(user(text)).toBe("NOT_INTERESTED"));

  it.each([
    "Asked to be removed from the calling list.", "The user requested no further calls.",
    "The person asked the AI not to call again.", "Asked to stop receiving calls.",
    "The lead does not want to be contacted.", "The customer opted out.",
    "Asked that calls cease.", "Revoked their consent.", "Requested to be taken off the list.", "Asked for their number to be removed.", "Asked to be left alone.",
  ])("opt-out in the summary: %s", (summary) => expect(judge({ summary, booked: true })).toBe("NOT_INTERESTED"));

  it.each([
    "Let's get this going, book me in", "Yes, take me through the demo", "Can you call me back? Now is not a good time.",
    "Don't worry, a demo is fine", "Get me the details about the meeting", "I'm interested, what's your number?",
    "I don't have your email, can you book me in", "I did not get your email, send me the details", "It'll take me a minute, but yes, book it",
    "You're not bothering me, go ahead and book it", "why not call me back tomorrow", "why don't you call me back tomorrow", "please stop by for a meeting",
    "please, stop by for a demo", "block my calendar and book it", "no, call me back", "it won't stop me, book it", "there is a bus stop, call back",
    "if I don't hear from you I'll book it myself", "I'd like to hear from you, book it", "try this number again tomorrow and book it",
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
    for (const text of ["don't you ever please ", "stop the ", "not a, ", "take my own ", "no more x ", "send me the ", "stop "]) user(text.repeat(10_000));
    // A summary is judged as it is, blank lines included.
    for (const text of ["\n", " ", "\n stop"]) judge({ summary: text.repeat(50_000) });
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

  // These would end a live call and block the number for every customer.
  it.each([
    "We don't email quotes, we mail them", "Can customers opt out?", "Do your emails let people unsubscribe?", "Does it block your number?",
    "I'm not calling to complain, go on", "No call me back tomorrow", "I said stop by on Tuesday", "I shouldn't call it a problem",
    "We don't call it a CRM", "No me llamo Juan",
  ])("ordinary talk is no clear opt-out: %s", (text) => expect(clearlyAskedToStop(text)).toBe(false));

  it.each([
    "Please, stop", "No calls.", "Unsubscribe", "Take us off the list", "I revoke my consent", "Quíteme de la lista", "No me llame",
    "We're busy. Please stop contacting us. Bye", "don’t phone me", "cease and desist", "No more calls please",
    "We told you not to call", "We want to opt out", "We do not want to be contacted", "We'd rather you didn't call", "Do not text this phone",
    "Please do not contact this business", "Quit calling here every day", "He doesn't want to be called",
  ])("a clear opt-out: %s", (text) => expect(clearlyAskedToStop(text)).toBe(true));

  it("a weekday or a note on its own line is still ours", () => {
    expect(judge({ transcript: "AI: Two options.\nMonday: at three, or you can unsubscribe\nUser: ok" })).toBe("OTHER");
  });

  it("a name inside a sentence is no speaker, and an unknown speaker is the person", () => {
    expect(judge({ transcript: "AI: Hi\nUser: I told your agent: stop calling me" })).toBe("NOT_INTERESTED");
    expect(judge({ transcript: "AI: Hi\nJohn: stop calling me" })).toBe("NOT_INTERESTED");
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

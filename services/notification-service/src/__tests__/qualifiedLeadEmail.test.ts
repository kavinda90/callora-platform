import { describe, it, expect } from "vitest";
import { qualifiedLeadEmail } from "../emails/qualifiedLead.js";

const email = (businessName: string, interestScore: number) =>
  qualifiedLeadEmail("Ann", { businessName, phone: "+14155550100", interestScore }, "Spring", "https://app.test/campaigns/c");

describe("the qualified lead email (CAL-177)", () => {
  it("shows the score out of 10, and opens the campaign", () => {
    const { subject, html } = email("Biz", 8);
    expect(subject).toContain("Biz just qualified (8/10)");
    expect(html).toContain("8/10");
    expect(html).not.toMatch(/\/100|threshold/i);
    expect(html).toContain('href="https://app.test/campaigns/c"');
  });

  it.each([[0, "1/10"], [90, "10/10"], [NaN, "1/10"]])("a score of %d is shown as %s", (score, shown) =>
    expect(email("Biz", score).subject).toContain(`(${shown})`),
  );

  it("text from outside is escaped", () => {
    expect(email("<script>x</script>", 8).html).not.toContain("<script>");
  });
});

it("a call that was judged late: says when it was, and doesn't hurry (CAL-287)", () => {
  const lead = { businessName: "Biz", phone: "+14155550100", interestScore: 9 };
  const { subject, html } = qualifiedLeadEmail("Ann", lead, "Spring", "https://app.test/c", new Date("2026-12-20T12:00:00Z"));
  expect(html).toContain("The call was on December 20.");
  expect(subject + html).not.toMatch(/just qualified|Strike|respond now/);
  expect(qualifiedLeadEmail("Ann", lead, "Spring", "https://app.test/c", new Date("x")).html).toContain("Strike");
});

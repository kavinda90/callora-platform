/** CAL-259: the invitation holds the inviter's address and the link, and nothing else a customer can choose. */
import { expect, it } from "vitest";
import { teamInvitationEmail } from "../emails/teamInvitation";

const URL = "https://app.example.test/accept-invitation#token=abc";

it("shows the address and the link, with a fixed subject", () => {
  const { subject, html } = teamInvitationEmail({ inviterEmail: "ann@example.test", acceptUrl: URL });
  expect(subject).toBe("You're invited to a team on Callora");
  expect(html).toContain("<strong>ann@example.test</strong> has invited you");
  expect(html).toContain(`href="${URL}"`);
  expect(html).toContain("7 days");
});

it("escapes the address", () => {
  const { subject, html } = teamInvitationEmail({ inviterEmail: '"<img src=x>"@example.test', acceptUrl: URL });
  expect(html).not.toContain("<img src=x>");
  expect(subject).toBe("You're invited to a team on Callora");
});

it("takes nothing else", () => {
  const extra = { inviterEmail: "ann@example.test", acceptUrl: URL, name: "Visit my shop", orgName: "Visit my shop", message: "Visit my shop" };
  expect(teamInvitationEmail(extra).html).not.toContain("Visit my shop");
});

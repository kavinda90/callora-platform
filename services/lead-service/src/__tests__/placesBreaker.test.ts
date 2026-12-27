/** CAL-196: a search Google refuses stops nobody else's; a wrong key of ours does. */
import { expect, it, vi } from "vitest";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("axios", () => ({ default: { post } }));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "key" }));

import { PlacesService } from "../services/places.js";

const refused = (details: unknown) =>
  Object.assign(new Error("x"), { response: { status: 400, data: { error: { status: "INVALID_ARGUMENT", details } } } });
const search = () => new PlacesService().findLeads("q").catch((err) => err);

it("counts a refused search never, a refused key always", async () => {
  for (const details of [undefined, "text", [null], [{ reason: "OTHER" }]]) {
    post.mockRejectedValue(refused(details));
    for (let i = 0; i < 3; i++) expect(await search()).toMatchObject({ status: 400, code: "INVALID_ARGUMENT" });
  }
  expect(post).toHaveBeenCalledTimes(12);

  post.mockRejectedValue(refused([{ reason: "API_KEY_INVALID" }]));
  for (let i = 0; i < 5; i++) expect(await search()).toMatchObject({ code: "API_KEY_INVALID" });
  await search();
  expect(post).toHaveBeenCalledTimes(17);
});

/** CAL-104: an ID given to a server action can't leave the API. */
import { describe, it, expect } from "vitest";
import { apiUrl } from "../frontend/src/lib/apiUrl";

const API = "http://edge:4000/api";
const PLATFORM = "http://edge:4000/api/platform";

describe("apiUrl", () => {
  it.each([
    [API, "/leads?cursor=a%2Fb&q=x y", "http://edge:4000/api/leads?cursor=a%2Fb&q=x%20y"],
    [API, "/deals/abc", "http://edge:4000/api/deals/abc"],
    [API, "/leads?next=../../metrics", "http://edge:4000/api/leads?next=../../metrics"],
    [PLATFORM, "/orgs/a", "http://edge:4000/api/platform/orgs/a"],
  ])("%s%s", (base, path, url) => expect(apiUrl(base, path)).toBe(url));

  it.each([
    [API, "/deals/../../metrics"],
    [API, "/deals/%2e%2e/.%2E/metrics"],
    [API, "/deals/..\\..\\metrics"],
    [API, "/deals/.\t./../metrics"],
    [API, "/.."],
    [API, "-internal/x"],
    [API, ".evil.test/x"],
    [PLATFORM, "/orgs/../../auth/me"],
  ])("refuses %s%s", (base, path) => expect(() => apiUrl(base, path)).toThrow("outside the API"));
});

/** CAL-238: what a page says about itself, in a time that grows with its length only. */
import { expect, it } from "vitest";
import { readPageMeta } from "../lib/pageMeta.js";

it("reads the title and meta tags, in any order and with either quote", () => {
  expect(
    readPageMeta(`<html><head><TITLE lang="en">\n Joe's\n Plumbing </TITLE>
      <meta content="We fix Joe's drains" name="description"><meta name='keywords' content='drain, , pipe'>
      <meta property="og:image" content="https://x.test/a.png"/><meta name="description" content="second">
      </head><svg><title>Icon</title></svg>`),
  ).toEqual({
    title: "Joe's Plumbing",
    description: "We fix Joe's drains",
    ogImage: "https://x.test/a.png",
    keywords: ["drain", "pipe"],
  });
});

it("nothing from a page without them", () => {
  const none = { title: undefined, description: undefined, ogImage: undefined, keywords: undefined };
  for (const html of ["", "<title></title>", "<title>open", "<meta", "<meta name=description>", "<metadata name='description' content='x'>"]) {
    expect(readPageMeta(html)).toEqual(none);
  }
});

it("cuts long texts", () => {
  const long = "x".repeat(3_000);
  const meta = readPageMeta(`<title>${long}</title><meta name="description" content="${long}">`);
  expect([meta.title!.length, meta.description!.length]).toEqual([200, 500]);
});

it("cuts no emoji in half", () => {
  expect(readPageMeta(`<title>${"x".repeat(199)}😀</title>`).title).toBe("x".repeat(199));
});

const fill = (part: string) => part.repeat(Math.ceil(256_000 / part.length));
it.each([
  "<meta ", "<meta name=", '<meta name="description" ', '<meta name="description" content=', "<title", "<title>", "<title ", "<", " ",
  'name="', "content = ", '<meta name="description" content="x>',
].flatMap((part) => [fill(part), `<meta ${fill(part)}>`, `<title>${fill(part)}`]))("a page of 250 KB takes no time (%#)", (html) => {
  const start = performance.now();
  readPageMeta(html);
  expect(performance.now() - start).toBeLessThan(500);
});

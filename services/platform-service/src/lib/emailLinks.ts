/**
 * The links in the data of an email an operator sends (CAL-166). They may only lead
 * to our own app: the email comes from our address, so people trust them.
 */
const LOOKS_LIKE_LINK = /\/\/|\bhttps?:|\bmailto:|\bwww\.|[a-z0-9-]\.[a-z]{2,}\//i;
/** A plain page of the app. Not the API, which holds the links of customers' emails. */
const APP_PAGE = /^\/(?!api(?:\/|$))(?:[\w-]+(?:\/[\w-]+)*\/?)?$/i;
/** What no link of ours needs, and what programs read in different ways. */
const ODD = /["'`<>\\\s]/;

/** The paths of the links, without the part after "?", which can hold a token; or null if one leads elsewhere. */
export function ownLinks(data: unknown, appOrigin: string): string[] | null {
  const origin = new URL(appOrigin).origin;
  const paths: string[] = [];
  const todo: [string, unknown][] = [["", data]];
  for (let next = todo.pop(); next; next = todo.pop()) {
    const [key, value] = next;
    if (value !== null && typeof value === "object") {
      for (const entry of Object.entries(value)) {
        // Entries of a list belong to the list's name.
        todo.push(Array.isArray(value) ? [key, entry[1]] : entry);
      }
      continue;
    }
    const named = /(url|link|href)s?$/i.test(key);
    if (value === undefined || value === null || (!named && !LOOKS_LIKE_LINK.test(String(value)))) continue;
    if (typeof value !== "string" || ODD.test(value) || !URL.canParse(value)) return null;
    const url = new URL(value);
    if (url.origin !== origin || url.username || url.password || !APP_PAGE.test(url.pathname)) return null;
    paths.push(url.pathname);
  }
  return paths;
}

/**
 * The address of an API request. An ID can come straight from the browser, as an
 * argument of a server action: `../../metrics` must not leave the API (CAL-104).
 */
export function apiUrl(base: string, path: string): string {
  const url = new URL(`${base}${path}`);
  const root = new URL(`${base}/`);
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) {
    throw new Error("Path outside the API");
  }
  return url.href;
}

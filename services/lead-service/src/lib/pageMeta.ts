/**
 * The title and meta tags of a web page someone else wrote. The page is read tag by
 * tag, never with a pattern over the whole text: the time then grows with its length
 * only, whatever it holds, and other customers' requests don't have to wait (CAL-238).
 */
export interface PageMeta {
  title?: string;
  description?: string;
  ogImage?: string;
  keywords?: string[];
}

const TAG_MAX = 4_000;
const ATTRIBUTE = /\b(name|property|content)\s{0,10}=\s{0,10}(?:"([^"]*)"|'([^']*)')/gi;

/** One line, without control characters: this text ends up in prompts. Postgres refuses half an emoji, so a cut leaves none. */
function oneLine(text: string | undefined, max: number): string | undefined {
  return text?.slice(0, TAG_MAX).replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, max).replace(/[\ud800-\udbff]$/, "") || undefined;
}

export function readPageMeta(html: string): PageMeta {
  let title: string | undefined;
  const meta = new Map<string, string>();
  const start = /<(title|meta)\b/gi;
  for (let tag = start.exec(html); tag; tag = start.exec(html)) {
    const end = html.indexOf(">", start.lastIndex);
    if (end === -1) break;
    if (tag[1].toLowerCase() === "title") {
      const close = html.indexOf("<", end);
      if (close === -1) break;
      title ??= oneLine(html.slice(end + 1, close), 200);
      start.lastIndex = close;
      continue;
    }
    const attributes: Record<string, string> = {};
    for (const [, name, double, single] of html.slice(start.lastIndex, Math.min(end, start.lastIndex + TAG_MAX)).matchAll(ATTRIBUTE)) {
      attributes[name.toLowerCase()] ??= double ?? single;
    }
    const key = (attributes.name ?? attributes.property)?.toLowerCase();
    if (key && attributes.content && !meta.has(key)) meta.set(key, attributes.content);
    start.lastIndex = end;
  }
  const keywords = oneLine(meta.get("keywords"), 1_000)?.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 10);
  return {
    title,
    description: oneLine(meta.get("description"), 500),
    ogImage: oneLine(meta.get("og:image"), 500),
    keywords,
  };
}

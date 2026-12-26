/**
 * The text of an inbound HTML email. The sender is a stranger, and this shares
 * its thread with live calls: every step takes linear time (CAL-174).
 */

// Of what is left after the unseen blocks. A reply is at the top.
export const MAX_HTML_CHARS = 500_000;

/**
 * Drops style, script, head and comment blocks. Done before the cap: some clients
 * put more than that in front of the reply. One pass; an unclosed block stays.
 */
function dropUnseen(html: string): string {
  const opener = /<!--|<(style|script|head)\b/gi;
  const unclosed = new Set<string>();
  let out = "";
  let from = 0;
  for (let found = opener.exec(html); found; found = opener.exec(html)) {
    const name = found[1]?.toLowerCase();
    const kind = name ?? "!--";
    if (unclosed.has(kind)) continue;
    const closer = name ? new RegExp(`</${name}\\s*>`, "gi") : /-->/g;
    // "<!-->" closes itself.
    closer.lastIndex = name ? opener.lastIndex : opener.lastIndex - 2;
    if (!closer.exec(html)) {
      unclosed.add(kind);
      continue;
    }
    out += html.slice(from, found.index);
    from = opener.lastIndex = closer.lastIndex;
  }
  return out + html.slice(from);
}

const ENTITIES = new Map(Object.entries({
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  lsquo: "\u2018",
  rsquo: "\u2019",
  agrave: "à",
  eacute: "é",
  uuml: "ü",
}));

function decodeEntity(whole: string, name: string): string {
  if (name[0] !== "#") return ENTITIES.get(name) ?? whole;
  const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
  // Postgres refuses a NUL, and half a surrogate pair is not a character.
  const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
  return valid ? String.fromCodePoint(code) : whole;
}

export function htmlToText(html: string): string {
  // "[^<>]", never "[^>]": that rescans the rest of the mail from every "<".
  return dropUnseen(html)
    .slice(0, MAX_HTML_CHARS)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    // Block edges end a line, or the opt-out words run into the next block.
    .replace(/<\/?(?:div|blockquote|li|tr)\b[^<>]*>/gi, "\n")
    .replace(/<[^<>]+>/g, "")
    .replace(/&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,8});/g, decodeEntity)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Email merge-tag renderer. Mirrored from backend/src/lib/mergeTags.ts.
 */

const TAG_RE = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g;

const HTML_ESCAPE: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function htmlEscape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => HTML_ESCAPE[c]);
}

function lookupPath(ctx: any, path: string): unknown {
  if (!ctx || typeof ctx !== "object") return undefined;
  const parts = path.split(".");
  let cur: any = ctx;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[p];
  }
  return cur;
}

/**
 * Characters of one built email, and of a subject's stored text. `io` also runs
 * calls and billing, in a small heap, and several emails are built at once.
 */
export const MAX_EMAIL = 1_000_000;
export const MAX_SUBJECT = 998;

/** A contact's fields and a trigger's data have no limit of their own. */
export const MAX_FIELD = 500;

/**
 * At most `max` characters, and only what the database stores: a null character or
 * half an emoji, as a cut can leave, makes every save of the text fail.
 */
export function cutText(text: string, max = MAX_FIELD): string {
  return text
    .slice(0, max)
    // eslint-disable-next-line no-control-regex
    .replace(/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

/** The text would be longer than `max`: many tags, each with a long value. */
export class TooLargeError extends Error {
  constructor() {
    super("rendered email is too large");
    this.name = "TooLargeError";
  }
}

export function renderMergeTags(
  template: string,
  ctx: Record<string, unknown> = {},
  { html = true, max = Infinity }: { html?: boolean; max?: number } = {}
): string {
  if (!template) return "";
  let length = template.length;
  if (length > max) throw new TooLargeError();
  return template.replace(TAG_RE, (match, key: string) => {
    let value = lookupPath(ctx, key);
    if (value === undefined && key.startsWith("contact.")) {
      value = lookupPath(ctx, key.slice("contact.".length));
    }
    const text = value === undefined || value === null ? "" : String(value);
    const out = html ? htmlEscape(text) : text;
    length += out.length - match.length;
    // Before the text is built, so that it never takes the memory.
    if (length > max) throw new TooLargeError();
    return out;
  });
}

/** Plain text on one line: a contact's name may hold line breaks or `&`. */
export function renderSubject(template: string, ctx: Record<string, unknown> = {}, max?: number): string {
  // eslint-disable-next-line no-control-regex
  return renderMergeTags(template, ctx, { html: false, max }).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();
}

export function buildMergeContext(opts: {
  email: string;
  contact?: {
    businessName?: string | null;
    email?: string | null;
    phone?: string | null;
    address?: string | null;
  } | null;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const cut = (v: string | null | undefined) => (v ? cutText(v) : null);
  const c = opts.contact
    ? {
        ...opts.contact,
        businessName: cut(opts.contact.businessName),
        phone: cut(opts.contact.phone),
        address: cut(opts.contact.address),
      }
    : null;
  const businessName = c?.businessName ?? "";
  const [firstName, ...rest] = businessName.split(" ");
  const lastName = rest.join(" ");
  return {
    email: opts.email,
    firstName: firstName ?? "",
    lastName: lastName ?? "",
    company: businessName,
    contact: c ?? {},
    ...(opts.extra ?? {}),
  };
}

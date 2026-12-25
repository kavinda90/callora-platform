/**
 * CAL-092: an error from Google's library or API can hold the whole API key, the
 * request and text about a customer. Only these fields of it may be logged.
 */
export interface SafeVendorError {
  name: string;
  status?: number;
  code?: string;
  /** The SMTP answer: 4xx may work later, 5xx never will. */
  smtp?: number;
  reason: string;
}

interface ErrorShape {
  name?: unknown;
  status?: unknown;
  code?: unknown;
  responseCode?: unknown;
  response?: { status?: unknown; data?: { error?: { status?: unknown } } };
}

const NAME = /^[A-Za-z]{1,64}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function token(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

function reasonFor(name: string, status: number | undefined): string {
  if (name === "SyntaxError") return "unreadable response";
  if (status === 401 || status === 403) return "access refused";
  if (status === 429) return "rate limited";
  if (status !== undefined && status >= 500) return "vendor error";
  if (status !== undefined && status >= 400) return "request rejected";
  return "request failed";
}

export function describeVendorError(err: unknown): SafeVendorError {
  const e = (err ?? {}) as ErrorShape;
  const name = token(e.name, NAME) ?? "Error";
  const rawStatus = e.status ?? e.response?.status;
  const status = typeof rawStatus === "number" && Number.isInteger(rawStatus) ? rawStatus : undefined;
  const code = token(e.response?.data?.error?.status, CODE) ?? token(e.code, CODE);
  const { responseCode: r } = e;
  const smtp = typeof r === "number" && Number.isInteger(r) && r >= 200 && r < 600 ? r : undefined;
  return { name, status, code, ...(smtp === undefined ? {} : { smtp }), reason: reasonFor(name, status) };
}

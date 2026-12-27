/**
 * CAL-092, CAL-221: an error from a vendor or the database can hold an API key, the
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
  message?: unknown;
  status?: unknown;
  httpStatus?: unknown;
  code?: unknown;
  responseCode?: unknown;
  response?: { status?: unknown; data?: { error?: { status?: unknown; details?: unknown } } };
}

export const WRONG_KEY = "API_KEY_INVALID";
const NAME = /^[A-Za-z]{1,64}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function token(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

/** Redis puts its code, such as OOM or READONLY, before the text. */
function redisCode(name: string, message: unknown): string | undefined {
  return name === "ReplyError" && typeof message === "string" ? /^[A-Z]{2,20}(?= )/.exec(message)?.[0] : undefined;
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
  const rawStatus = e.status ?? e.httpStatus ?? e.response?.status;
  const status = typeof rawStatus === "number" && Number.isInteger(rawStatus) ? rawStatus : undefined;
  const details = e.response?.data?.error?.details;
  // Google answers 400 for a wrong key too; only this reason tells it from a bad request.
  const wrongKey = Array.isArray(details) && details.some((d) => d?.reason === WRONG_KEY);
  const code = (wrongKey ? WRONG_KEY : undefined) ?? token(e.response?.data?.error?.status, CODE) ?? token(e.code, CODE) ?? redisCode(name, e.message);
  const { responseCode: r } = e;
  const smtp = typeof r === "number" && Number.isInteger(r) && r >= 200 && r < 600 ? r : undefined;
  return { name, status, code, ...(smtp === undefined ? {} : { smtp }), reason: reasonFor(name, status) };
}

/** An error to throw in its place: the same status and code, no vendor text and no cause. */
export function vendorFailure(prefix: string, err: unknown): Error {
  const { status, code, reason } = describeVendorError(err);
  const facts = [status === undefined ? "" : `status ${status}`, code ?? ""].filter(Boolean).join(", ");
  return Object.assign(new Error(`${prefix}: ${reason}${facts ? ` (${facts})` : ""}`), { status, code });
}

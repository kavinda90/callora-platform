/**
 * What an event may tell Sentry (CAL-114). The SDK attaches the request by itself:
 * login tokens, cookies, the body (passwords included) and the query string. This
 * keeps a short list of harmless fields, so that a new one is dropped, not sent.
 *
 * services/api-gateway/src/sentryScrub.ts and frontend/src/lib/sentryScrub.ts are
 * copies, because neither can import this package; a test compares them.
 */
type Fields = Record<string, unknown>;

const CONTEXTS = ["trace", "runtime", "os", "app", "device", "browser", "culture"];
const TRACE = ["trace_id", "span_id", "parent_span_id", "op", "status", "origin"];
const SPAN_DATA = [
  "sentry.op",
  "sentry.origin",
  "sentry.source",
  "sentry.sample_rate",
  "http.method",
  "http.request.method",
  "http.route",
  "http.status_code",
  "http.response.status_code",
  "express.name",
  "express.type",
  "db.system",
  "db.operation",
];

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick(value: unknown, keys: string[]): Fields {
  if (!isFields(value)) return {};
  return Object.fromEntries(keys.filter((k) => value[k] !== undefined).map((k) => [k, value[k]]));
}

/** Vendor keys, reset tokens and stream tokens travel after the `?` or `#`. */
function withoutQuery(value: unknown): string | undefined {
  return typeof value === "string" ? value.split(/[?#]/, 1)[0] : undefined;
}

/** One span: also for `beforeSendSpan`. */
export function scrubSpan<T extends object>(span: T): T {
  const s = span as Fields;
  s.data = pick(s.data, SPAN_DATA);
  if (s.description !== undefined) s.description = withoutQuery(s.description);
  return span;
}

/** For `beforeSend` and `beforeSendTransaction`. */
export function scrubEvent<T extends object>(event: T): T {
  const e = event as Fields;
  if (e.request !== undefined) {
    const request = isFields(e.request) ? e.request : {};
    e.request = { method: request.method, url: withoutQuery(request.url) };
  }
  if (e.transaction !== undefined) e.transaction = withoutQuery(e.transaction);
  if (e.contexts !== undefined) {
    const contexts = pick(e.contexts, CONTEXTS);
    if (isFields(contexts.trace)) {
      contexts.trace = { ...pick(contexts.trace, TRACE), data: pick(contexts.trace.data, SPAN_DATA) };
    }
    e.contexts = contexts;
  }
  if (Array.isArray(e.spans)) e.spans.forEach((span: unknown) => isFields(span) && scrubSpan(span));
  // Breadcrumbs repeat log lines and the URLs of outgoing requests.
  delete e.breadcrumbs;
  delete e.extra;
  delete e.user;
  return event;
}

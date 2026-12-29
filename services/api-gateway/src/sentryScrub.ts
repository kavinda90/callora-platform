/**
 * What an event may tell Sentry (CAL-114). The SDK attaches the request by itself:
 * login tokens, cookies, the body (passwords included) and the query string. This
 * keeps a short list of harmless fields, so that a new one is dropped, not sent.
 *
 * services/api-gateway/src/sentryScrub.ts and frontend/src/lib/sentryScrub.ts are
 * copies, because neither can import this package; a test compares them.
 */
type Fields = Record<string, unknown>;

const EVENT = [
  "event_id", "type", "timestamp", "start_timestamp", "level", "platform", "logger", "server_name",
  "release", "dist", "environment", "message", "logentry", "exception", "threads", "fingerprint",
  "transaction", "transaction_info", "request", "contexts", "tags", "spans", "measurements",
  "modules", "sdk", "debug_meta",
  // The SDK's own, removed before sending.
  "sdkProcessingMetadata",
];
const TAGS = ["request_id", "path", "service"];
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

const PHONE = /^\+?\d[\d\s().-]{6,}$/;

function maskSegment(segment: string): string {
  let text = segment;
  try {
    text = decodeURIComponent(segment);
  } catch {
    // Not encoded.
  }
  return text.includes("@") || PHONE.test(text) ? "[masked]" : segment;
}

/**
 * Vendor keys, reset tokens and stream tokens travel after the `?` or `#`; some
 * paths hold a phone number or an email address.
 */
function safeUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.split(/[?#]/, 1)[0].split("/").map(maskSegment).join("/");
}

/** Where a line of code is. For code of the page itself, a browser gives the page's whole address. */
function safeFile(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const mask = (part: string): string => (part.startsWith("@") ? part : maskSegment(part)); // "@sentry" is a package
  return value.split(/[?#]/, 1)[0].split("/").map(mask).join("/");
}

/** The database client quotes the whole query, with its values. */
function safeText(text: unknown, type?: unknown): unknown {
  const fromDatabase = /^PrismaClient/.test(String(type)) || (typeof text === "string" && /prisma/i.test(text));
  return fromDatabase ? "[database error]" : text;
}

/** One span: also for `beforeSendSpan`, which can't drop a span. */
export function scrubSpan<T extends object>(span: T): T {
  const s = span as Fields;
  s.data = pick(s.data, SPAN_DATA);
  delete s.links;
  if (typeof s.description === "string") {
    // Elsewhere it can be a whole command: a Redis key holds the caller's address.
    const isRequest = typeof s.op === "string" && /^http|express$/.test(s.op);
    s.description = isRequest ? safeUrl(s.description) : s.description.split(/\s/, 1)[0];
  }
  return span;
}

function scrub(e: Fields): void {
  for (const key of Object.keys(e)) if (!EVENT.includes(key)) delete e[key];
  if (e.request !== undefined) {
    const request = isFields(e.request) ? e.request : {};
    e.request = { method: request.method, url: safeUrl(request.url) };
  }
  if (e.transaction !== undefined) e.transaction = safeUrl(e.transaction);
  // Becomes the header around the event, which no hook sees: it names the raw path.
  const internal = e.sdkProcessingMetadata;
  if (isFields(internal) && isFields(internal.dynamicSamplingContext)) {
    const { transaction: _path, ...context } = internal.dynamicSamplingContext;
    internal.dynamicSamplingContext = context;
  }
  if (e.tags !== undefined) {
    const tags = pick(e.tags, TAGS);
    if (tags.path !== undefined) tags.path = safeUrl(tags.path);
    e.tags = tags;
  }
  if (e.contexts !== undefined) {
    const contexts = pick(e.contexts, CONTEXTS);
    if (isFields(contexts.trace)) {
      contexts.trace = { ...pick(contexts.trace, TRACE), data: pick(contexts.trace.data, SPAN_DATA) };
    }
    e.contexts = contexts;
  }
  if (Array.isArray(e.spans)) e.spans.forEach((span: unknown) => isFields(span) && scrubSpan(span));
  const exceptions = isFields(e.exception) && Array.isArray(e.exception.values) ? e.exception.values : [];
  if (e.message !== undefined) e.message = safeText(e.message);
  if (e.logentry !== undefined) e.logentry = { message: safeText(isFields(e.logentry) ? e.logentry.message : undefined) };
  for (const exception of exceptions.filter(isFields)) {
    exception.value = safeText(exception.value, exception.type);
    const { stacktrace } = exception;
    const frames = isFields(stacktrace) && Array.isArray(stacktrace.frames) ? stacktrace.frames : [];
    for (const frame of frames.filter(isFields)) {
      delete frame.vars; // the values of local variables
      for (const key of ["filename", "abs_path"]) if (key in frame) frame[key] = safeFile(frame[key]);
    }
  }
}

/** For `beforeSend` and `beforeSendTransaction`. */
export function scrubEvent<T extends object>(event: T): T | null {
  try {
    scrub(event as Fields);
    return event;
  } catch {
    // Dropped: if this threw, the SDK would report it in an unfiltered event.
    return null;
  }
}

/**
 * For `tracesSampler`. A fixed rate, whatever the caller's `sentry-trace` header
 * asks for: anyone could otherwise use up the quota.
 */
export function sampleAt(rate: number): () => number {
  return () => rate;
}

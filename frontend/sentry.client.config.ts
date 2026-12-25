import * as Sentry from "@sentry/nextjs";
import { sampleAt, scrubEvent, scrubSpan } from "./src/lib/sentryScrub";

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NEXT_PUBLIC_SENTRY_ENV || process.env.NODE_ENV,
    tracesSampler: sampleAt(Number(process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE || "0.1")),
    // No trace headers to anyone we call: they carry the path and Sentry's key.
    tracePropagationTargets: [],
    // Only a short list of fields leaves the app (CAL-114).
    beforeSend: scrubEvent,
    beforeSendTransaction: scrubEvent,
    beforeSendSpan: scrubSpan,
  });
}

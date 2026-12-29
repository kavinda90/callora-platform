"use client";

import { useState } from "react";
import * as Sentry from "@sentry/nextjs";
import { sampleAt, scrubEvent, scrubSpan } from "@/lib/sentryScrub";

/** Put it before what it watches: it starts while it is rendered, not after. */
export function StartErrorReports({ dsn, environment }: { dsn: string; environment: string }) {
  useState(() => {
    // Once per page load, also when two layouts have it.
    if (typeof window === "undefined" || Sentry.getClient()) return;
    Sentry.init({
      dsn,
      environment,
      // Errors only: no page views, no timings.
      integrations: (defaults) => defaults.filter(({ name }) => name !== "BrowserSession" && name !== "BrowserTracing"),
      tracesSampler: sampleAt(0),
      // No trace headers to anyone we call: they carry the path and Sentry's key.
      tracePropagationTargets: [],
      // Only a short list of fields leaves the browser (CAL-114).
      beforeSend: scrubEvent,
      beforeSendTransaction: scrubEvent,
      beforeSendSpan: scrubSpan,
    });
  });
  return null;
}

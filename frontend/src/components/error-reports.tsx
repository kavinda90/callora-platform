import { StartErrorReports } from "./start-error-reports";

/**
 * Starts error reports in the browser (CAL-123). The address is read here, on the
 * server, because the image is built without it. So this belongs in a layout that is
 * rendered on each request: a page made at build time would keep it empty.
 */
export function ErrorReports() {
  const dsn = process.env.SENTRY_DSN;
  return dsn ? <StartErrorReports dsn={dsn} environment={process.env.SENTRY_ENV || process.env.NODE_ENV} /> : null;
}

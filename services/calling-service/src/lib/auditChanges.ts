/**
 * CAL-278: a row in the customer's audit log for each change to the call
 * configuration. It names the fields, not their values: a script or a phone number
 * doesn't belong in a log.
 */
import type { NextFunction, Request, Response } from "express";
import { writeAuditLog } from "./audit.js";

/** By the first part of the path. Not here: what changes no setting, and undoing an opt-out, which has its own row. */
const ENTITIES = new Map([
  ["availability", "AvailabilityRule"],
  ["pricing", "PricingItem"],
  ["escalation", "EscalationRoute"],
  ["prompts", "PromptVariant"],
  ["local-presence", "LocalPresenceNumber"],
  ["calendar", "CalendarConnection"],
]);
const VERBS: Partial<Record<string, string>> = { POST: "CREATE", PATCH: "UPDATE", DELETE: "DELETE" };

export function auditChanges(req: Request, res: Response, next: NextFunction): void {
  const [first, second, third] = req.path.split("/").filter(Boolean);
  const entity = ENTITIES.get(first ?? "");
  const verb = VERBS[req.method];
  // Starting a connection changes nothing yet.
  if (!entity || !verb || (first === "calendar" && verb !== "DELETE")) return next();

  let created: unknown;
  const json = res.json.bind(res);
  res.json = (body: unknown) => {
    created = (body as { id?: unknown } | null)?.id;
    return json(body);
  };
  res.on("finish", () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return;
    // POST /local-presence/:id/quarantine and the like change an existing row.
    const step = verb === "CREATE" && second ? (third ?? "").replace(/-/g, "_").toUpperCase() : verb;
    const id = first === "calendar" ? third : second ?? (typeof created === "string" ? created : null);
    // Validated by the route: only the names of real fields.
    const fields = step === "UPDATE" ? Object.keys((req.body as object | undefined) ?? {}) : [];
    void writeAuditLog(req, `CALL_CONFIG_${step}`, entity, id, fields.length ? { fields } : undefined);
  });
  next();
}

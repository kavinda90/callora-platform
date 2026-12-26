/**
 * The fake database of tests/_helpers/fake-org-db.ts, with the one JSON filter
 * the automation worker and timer use: `context: { path, equals | lte }`. The
 * rows are matched without an await, so that a compare-and-set stays one step.
 */
type Args = { where?: Record<string, any> } | undefined;

function holds(context: unknown, { path, equals, lte }: { path: string[]; equals?: unknown; lte?: number }): boolean {
  const value = path.reduce<any>((at, key) => at?.[key], context);
  if (equals !== undefined) return value === equals;
  return typeof value === "number" && lte !== undefined && value <= lte;
}

export function withJsonPath(db: any): any {
  return new Proxy(db, {
    get(target, prop: string) {
      if (prop === "$transaction") {
        return (work: any) =>
          target.$transaction(typeof work === "function" ? (tx: unknown) => work(withJsonPath(tx)) : work);
      }
      if (prop !== "emailAutomationRun") return target[prop];
      return new Proxy(target[prop], {
        get: (delegate, op: string) => (args: Args) => {
          const { context, ...where } = args?.where ?? {};
          if (!context) return delegate[op](args);
          const ids = target
            .rows("emailAutomationRun")
            .filter((r: { context: unknown }) => holds(r.context, context))
            .map((r: { id: string }) => r.id);
          return delegate[op]({ ...args, where: { ...where, AND: [{ id: { in: ids } }] } });
        },
      });
    },
  });
}

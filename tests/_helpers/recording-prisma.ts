/** A Prisma stand-in that records every call. `answers["user.findUnique"]` sets a result. */
// Kept outside the module: after `vi.resetModules()` an app loads a second copy of
// this file, whose calls a test would otherwise never see.
const kept = globalThis as { recordingPrisma?: { calls: string[]; answers: Record<string, () => unknown> } };
export const { calls, answers } = (kept.recordingPrisma ??= { calls: [], answers: {} });

function method(name: string) {
  return (..._args: unknown[]) => {
    calls.push(name);
    try {
      return Promise.resolve(answers[name] ? answers[name]() : null);
    } catch (err) {
      return Promise.reject(err);
    }
  };
}

export const prisma = new Proxy(
  {},
  {
    get(_t, model: string) {
      if (model === "then") return undefined;
      if (model.startsWith("$")) return method(model);
      return new Proxy({}, { get: (_m, op: string) => method(`${model}.${op}`) });
    },
  }
);

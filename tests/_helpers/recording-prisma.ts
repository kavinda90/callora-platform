/** A Prisma stand-in that records every call. `answers["user.findUnique"]` sets a result. */
export const calls: string[] = [];
export const answers: Record<string, () => unknown> = {};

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

export class TimedOutError extends Error {
  readonly name = "TimedOutError";
  constructor() {
    super("timed out");
  }
}

/**
 * Rejects if `work` takes too long. A queue command waits for as long as Redis is
 * away (`maxRetriesPerRequest: null`), so without this it never fails.
 */
export async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new TimedOutError()), ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

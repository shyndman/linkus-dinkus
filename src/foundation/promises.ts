/**
 * General-purpose Promise combinators and timeout helpers built on `Promise.withResolvers`.
 */

export type TimeoutOutcome<T> =
  | Readonly<{ status: "settled"; value: T }>
  | Readonly<{ status: "timed-out" }>;

/**
 * Awaits `operation` up to `timeoutMs`, returning a discriminated settlement outcome
 * without leaving an unresolvable race promise behind.
 */
export async function raceWithTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<TimeoutOutcome<T>> {
  const { promise, resolve, reject } = Promise.withResolvers<TimeoutOutcome<T>>();

  const timer = setTimeout((): void => {
    resolve({ status: "timed-out" });
  }, timeoutMs);

  operation.then(
    (value): void => resolve({ status: "settled", value }),
    (error: unknown): void => reject(error),
  );

  try {
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}
